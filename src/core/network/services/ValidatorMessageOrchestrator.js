import { generateUUID, publicKeyToAddress } from '../../../utils/helpers.js';
import { isHtlc, operationToPayload } from '../../../utils/applyOperations.js';
import { TransactionExpiryMismatchError, ValidationError } from '../../../utils/errors.js';
import { matchesTxv } from '../../state/utils/transactionValidity.js';
import PartialHtlcValidator from '../protocols/validators/shared/validators/PartialHtlcValidator.js';
import { networkMessageFactory } from "../../../messages/network/v1/networkMessageFactory.js";
import { NETWORK_CAPABILITIES, NetworkResultCode } from "../../../utils/constants.js";
import {
    unsafeEncodeApplyOperation
} from "../../../codecs/apply/applyOperationCodec.js";
import { normalizeMessageByOperationType } from "../../../utils/normalizers.js";
import { resultToValidatorAction, SENDER_ACTION } from "../protocols/validators/v1/connectionPolicies.js";
import { getResultCode, V1ProtocolError } from '../protocols/validators/v1/V1ProtocolError.js';
import { isPeerConnectionError } from '../shared/PeerConnectionManager.js';
/**
 * ValidatorMessageOrchestrator coordinates message submission, retry, and validator management.
 * It works with ValidatorConnectionManager and ledger state to ensure reliable message delivery.
 */
class ValidatorMessageOrchestrator {
    #config;
    #wallet;
    #idempotentSuccessCodes = new Set([
        NetworkResultCode.RESULT_CODE_TX_ALREADY_EXISTS,
        NetworkResultCode.RESULT_CODE_OPERATION_ALREADY_COMPLETED,
    ]);
    /**
     * Attempts to send a message to validators with retries and state checks.
     * @param {ValidatorConnectionManager} validatorConnectionManager - The connection manager instance
     * @param {object} state - The state to look for the message outcome
     * @param {Config} config - Configuration options:
     */
    constructor(validatorConnectionManager, state, config, wallet) {
        this.validatorConnectionManager = validatorConnectionManager;
        this.state = state;
        this.#config = config;
        this.#wallet = wallet;
    }

    /**
     * Picks a validator for an outgoing message while avoiding requester self-validation.
     *
     * ValidatorObserverService already prevents connecting to the local node itself.
     * This method handles a different case: for a given message, we avoid selecting
     * a validator whose address equals `message.address` (requester), because
     * validator-side checks reject that flow.
     *
     * @param {object} message Outgoing operation payload.
     * @param {string} [message.address] Requester address (bech32m).
     * @param {Set<string>} expiredPeers Validators that reported expiry for this submission.
     * @returns {Promise<string|null>} Selected validator public key hex, or null when unavailable.
     */
    async #pickValidatorForMessage(message, expiredPeers) {
        const requesterAddress = message?.address;

        if (!requesterAddress) return null
        
        const connected = this.validatorConnectionManager.connectedPeers();
        if (!Array.isArray(connected) || connected.length === 0) {
            return null;
        }

        const pool = connected.filter((publicKey) => {
            return !expiredPeers.has(publicKey) && publicKeyToAddress(publicKey, this.#config) !== requesterAddress;
        });
        if (!pool.length && !expiredPeers.size) pool.push(...connected);

        while (pool.length > 0) {
            const index = Math.floor(Math.random() * pool.length);
            const [publicKey] = pool.splice(index, 1);
            const address = publicKeyToAddress(publicKey, this.#config);
            if (await this.state.isValidatorAddress(address)) return publicKey;
            this.validatorConnectionManager.remove(publicKey);
        }
        return null;
    }

    /**
     * Sends a message to a single randomly selected connected validator.
     * @param {object} message - The message object to be sent
     * @param retries - The current retry count for this message
     * @returns {Promise<boolean>} - true if successful, false otherwise
     * @throws {V1ProtocolError} When local validation confirms expiry.
     * @throws {TransactionExpiryMismatchError} When remote expiry cannot be confirmed locally and retries run out.
     */
    async send(message, retries = 0) {
        return this.#send(message, retries, new Set());
    }

    async #send(message, retries, expiredPeers) {
        const exhausted = retries > this.#config.maxRetries;
        const validatorPublicKey = exhausted ? null : await this.#pickValidatorForMessage(message, expiredPeers);
        if (!validatorPublicKey) {
            if (expiredPeers.size) throw new TransactionExpiryMismatchError();
            if (exhausted) console.warn('ValidatorMessageOrchestrator: Max retries reached. Aborting send.');
            return false;
        }

        const retry = () => this.#send(message, retries + 1, expiredPeers);
        console.log("Sending message to validator:", publicKeyToAddress(validatorPublicKey, this.#config));

        /* NOTE: Since the retry logic for Legacy is handled here, and is very unique to the protocol,
        * it was decided to not change ValidatorMessageOrchestrator send method in the refactor to make protocols transparent.
        * As the Legacy protocol is going to be deprecated soon, it was decided to keep the retry logic 
        * here instead of abstracting it in the protocol implementation. 
        * If we were to abstract it, we would need to add protocol-specific logic in the ValidatorProtocolSession
        * or ValidatorProtocolInterface, which would make them less clean and more coupled with the specifics of the protocols.
        * The parts to be refactored in the future are marked with TODO comments.
        */

        // TODO: After Legacy is deprecated, we don't need to check preferred protocol here.
        const validatorConnection = this.validatorConnectionManager.getConnection(validatorPublicKey);
        if (!validatorConnection) return retry();
        const preferredProtocol = validatorConnection.protocolSessions.validator.preferredProtocol;
        let success = false;
        if (preferredProtocol === validatorConnection.protocolSessions.validator.supportedProtocols.LEGACY) {

            try {
                success = await this.#attemptSendMessageForLegacy(validatorPublicKey, message);
            } catch {
                return retry();
            }
            if (!success) {
                // Remove validator and retry
                this.validatorConnectionManager.remove(validatorPublicKey);
                return retry();
            }
        } else if (preferredProtocol === validatorConnection.protocolSessions.validator.supportedProtocols.V1) {
            // TODO: This is probably better placed inside the V1 protocol definition.
            // Both protocols should receive a 'canonical' message and solve the encodings internally
            // Refactor 
            const normalizedMessage = normalizeMessageByOperationType(message, this.#config)
            const encodedTransaction = unsafeEncodeApplyOperation(normalizedMessage)
            const v1Message = await networkMessageFactory(this.#wallet, this.#config)
                .buildBroadcastTransactionRequest(
                    generateUUID(),
                    encodedTransaction,
                    NETWORK_CAPABILITIES
                );

            let resultCode;
            try {
                resultCode = await this.validatorConnectionManager.sendSingleMessage(v1Message, validatorPublicKey);
                if (await this.#isIdempotentSuccess(resultCode, message)) return true;
            } catch (error) {
                resultCode = getResultCode(error);
                if (resultCode !== NetworkResultCode.RESULT_CODE_TX_EXPIRED) {
                    if (isPeerConnectionError(error)) {
                        console.warn(`ValidatorMessageOrchestrator: Connection Error: ${error.message}`);
                    } else {
                        this.validatorConnectionManager.remove(validatorPublicKey);
                    }
                    return retry();
                }
            }

            const action = resultToValidatorAction(resultCode);
            switch (action) {
                case SENDER_ACTION.SUCCESS:
                    this.incrementSentCount(validatorPublicKey);
                    if (this.shouldRemove(validatorPublicKey)) {
                        this.validatorConnectionManager.remove(validatorPublicKey);
                    }
                    return true;
                case SENDER_ACTION.ROTATE:
                    this.validatorConnectionManager.remove(validatorPublicKey);
                    return false;
                case SENDER_ACTION.NO_ROTATE:
                    if (resultCode !== NetworkResultCode.RESULT_CODE_TX_EXPIRED) return false;
                    // V1 does not say which peer is ahead. Keep the connection for other submissions.
                    await this.#recheckExpiry(normalizedMessage);
                    expiredPeers.add(validatorPublicKey);
                    return retry();
                default:
                    this.validatorConnectionManager.remove(validatorPublicKey);
                    console.warn(
                        `ValidatorMessageOrchestrator: Unrecognized action from connectionPolicies: ${action}.
                         ResultCode was: ${resultCode}. Removing validator ${publicKeyToAddress(validatorPublicKey, this.#config)}`
                    );
                    return false;
            }
        }
        return success;
    }

    async #recheckExpiry(payload) {
        if (isHtlc(payload.type)) {
            // A claim can expire at its refund epoch while its TXV is still valid.
            const validator = new PartialHtlcValidator(this.state, null, this.#config);
            try {
                await validator.validate(payload);
            } catch (error) {
                if (error instanceof V1ProtocolError && error.resultCode !== NetworkResultCode.RESULT_CODE_TX_EXPIRED) {
                    throw new ValidationError(error.message);
                }
                throw error;
            }
            return;
        }

        const operation = payload[operationToPayload(payload.type)];
        if (!matchesTxv(await this.state.getTxvWindow(), operation.txv)) {
            throw new V1ProtocolError(NetworkResultCode.RESULT_CODE_TX_EXPIRED, 'Transaction has expired.');
        }
    }

    /**
     * Determines whether a non-OK result code should be treated as a success due to idempotency.
     *
     * This handles the retry scenario where a requester did not receive or accept the response
     * from the first validator that committed the transaction. On retry, a second validator may
     * return TX_ALREADY_EXISTS or OPERATION_ALREADY_COMPLETED because the tx was already
     * processed. Those codes are not errors — they confirm the operation succeeded.
     *
     * To safely treat these as success, we check whether the local unsigned state for the tx
     * has been committed. This ensures we only acknowledge idempotent success when the state
     * change is actually observable locally, not just because the result code matched.
     */
    async #isIdempotentSuccess(resultCode, message) {
        if (!this.#idempotentSuccessCodes.has(resultCode)) return false;

        const txHash = this.#extractTxHash(message);
        if (!txHash) return false;

        // A short wait covers the race where a first validator committed the tx
        // and a retried validator only observes it as "already exists/completed".
        const timeout = this.#config.messageValidatorResponseTimeout ?? 2000;
        return await this.waitForUnsignedState(txHash, timeout);
    }

    async waitForUnsignedState(txHash, timeout) {
        return this.state.waitForUnsigned(txHash, timeout);
    }

    #extractTxHash(message) {
        if (!message || !Number.isInteger(message.type)) return null;

        const payloadKey = operationToPayload(message.type);
        const txHash = message?.[payloadKey]?.tx;
        return typeof txHash === 'string' && txHash.length > 0 ? txHash : null;
    }

    // TODO: Delete this function after legacy protocol is deprecated
    async #attemptSendMessageForLegacy(validatorPublicKey, message) {
        const deductedTxType = operationToPayload(message.type);
        await this.validatorConnectionManager.sendSingleMessage(message, validatorPublicKey);
        const appeared = await this.state.waitForUnsigned(
            message[deductedTxType].tx,
            this.#config.messageValidatorResponseTimeout
        );
        if (appeared) {
            this.incrementSentCount(validatorPublicKey);
            if (this.shouldRemove(validatorPublicKey)) {
                this.validatorConnectionManager.remove(validatorPublicKey);
            }
            return true;
        }
        return false;
    }

    incrementSentCount(validatorPubKey) {
        this.validatorConnectionManager.incrementSentCount(validatorPubKey);
    }

    shouldRemove(validatorPubKey) {
        return this.validatorConnectionManager.getSentCount(validatorPubKey) >= this.#config.messageThreshold;
    }
}

export default ValidatorMessageOrchestrator;
