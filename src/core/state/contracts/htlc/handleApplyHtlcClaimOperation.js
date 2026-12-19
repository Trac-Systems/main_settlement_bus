import b4a from 'b4a';
import { EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH, OperationType, PUBLIC_KEY_LENGTH } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, isZeroBuffer, ZERO_WK } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import nodeEntryUtils, { NODE_ENTRY_SIZE } from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { toBalance } from '../../utils/balance.js';
import * as escrowEntryUtils from '../../utils/escrowEntry.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyHtlcClaimOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyHtlcClaimOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateHtlcClaimOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }
        if (!Object.hasOwn(op.hco, "vs") || !Object.hasOwn(op.hco, "va") || !Object.hasOwn(op.hco, "vn")) {
            return this._failApply("Operation is not complete.");
        }
        if (b4a.equals(op.address, op.hco.va)) {
            return this._failApply("Validator cannot sign its own transaction.");
        }
        if (b4a.equals(op.hco.in, op.hco.vn)) {
            return this._failApply("Nonces should not be the same.");
        }
        if (b4a.equals(op.hco.is, op.hco.vs)) {
            return this._failApply("Signatures should not be the same.");
        }

        const submitterAddress = addressUtils.bufferToAddress(op.address, this._config.addressPrefix);
        if (submitterAddress === null) {
            return this._failApply("Submitter address is invalid.");
        }

        const submitterPublicKey = tracCryptoApi.address.decodeSafe(submitterAddress);
        if (!isBufferValid(submitterPublicKey, PUBLIC_KEY_LENGTH) || isZeroBuffer(submitterPublicKey)) {
            return this._failApply("Submitter public key is invalid.");
        }

        const message = createMessage(
            this._config.networkId,
            op.hco.txv,
            op.hco.li,
            op.hco.pi,
            op.hco.in,
            OperationType.HTLC_CLAIM
        );
        if (message.length === 0) {
            return this._failApply("Invalid claim message.");
        }

        const txHash = await tracCryptoApi.hash.blake3Safe(message);
        if (!isBufferValid(txHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash claim message.");
        }
        if (!b4a.equals(txHash, op.hco.tx)) {
            return this._failApply("Claim transaction hash is invalid.");
        }
        if (!tracCryptoApi.signature.verify(op.hco.is, txHash, submitterPublicKey)) {
            return this._failApply("Claim submitter signature is invalid.");
        }

        const validatorAddress = addressUtils.bufferToAddress(op.hco.va, this._config.addressPrefix);
        if (validatorAddress === null) {
            return this._failApply("Validator address is invalid.");
        }
        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddress);
        if (!isBufferValid(validatorPublicKey, PUBLIC_KEY_LENGTH) || isZeroBuffer(validatorPublicKey)) {
            return this._failApply("Validator public key is invalid.");
        }
        const validatorMessage = createMessage(
            this._config.networkId,
            op.hco.tx,
            op.hco.vn,
            OperationType.HTLC_CLAIM
        );
        if (validatorMessage.length === 0) {
            return this._failApply("Invalid validator message.");
        }
        const validatorHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
        if (!isBufferValid(validatorHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash validator message.");
        }
        if (!tracCryptoApi.signature.verify(op.hco.vs, validatorHash, validatorPublicKey)) {
            return this._failApply("Validator signature is invalid.");
        }
        const validatorEntry = await this._getEntryApply(validatorAddress, batch);
        if (!await this._isValidatorValidApply(validatorEntry, node, op)) {
            return this._failApply("Validator consistency check failed.");
        }

        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null || !b4a.equals(op.hco.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const claimTxHashHex = b4a.toString(op.hco.tx, 'hex');
        if (await this._getEntryApply(claimTxHashHex, batch) !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        const escrowKey = EntryType.HTLC_ESCROW + b4a.toString(op.hco.li, 'hex');
        const escrowBuffer = await this._getEntryApply(escrowKey, batch);
        if (escrowBuffer === null) {
            return this._failApply("HTLC escrow does not exist.");
        }
        const escrow = escrowEntryUtils.decode(escrowBuffer, this._config.addressPrefix);
        if (!escrow || !b4a.equals(escrow.lockId, op.hco.li)) {
            return this._failApply("HTLC escrow is invalid.");
        }
        if (escrow.status !== escrowEntryUtils.Status.PENDING) {
            return this._ignoreApply("HTLC escrow is already settled.");
        }

        const currentEpoch = await this._getEntryApply(EntryType.EPOCH_CURRENT, batch);
        if (!isBufferValid(currentEpoch, EPOCH_BYTE_LENGTH)) {
            return this._failApply("Current epoch is not initialized or is invalid.");
        }
        if (b4a.compare(currentEpoch, escrow.refundEpoch) >= 0) {
            return this._ignoreApply("Claim window has expired.");
        }

        const settlement = escrowEntryUtils.makeClaim(escrowBuffer, op.hco.pi, currentEpoch, this._config.addressPrefix);
        if (settlement === null) {
            return this._failApply("HTLC preimage or escrow transition is invalid.");
        }

        const payouts = [
            [settlement.address, settlement.amount],
            [settlement.additionalFeeRecipientAddress, settlement.additionalFeeAmount],
        ];
        const credits = new Map();
        for (const [addressBytes, amount] of payouts) {
            if (addressBytes === null) continue;
            const address = addressUtils.bufferToAddress(addressBytes, this._config.addressPrefix);
            if (address === null || amount === null) {
                return this._failApply("Settlement recipient or amount is invalid.");
            }
            const total = credits.has(address) ? credits.get(address).add(amount) : amount;
            if (total === null) {
                return this._failApply("Settlement amount overflow.");
            }
            credits.set(address, total);
        }

        const changes = [];
        for (const [address, amount] of credits) {
            const entryBuffer = await this._getEntryApply(address, batch);
            let updatedEntry;
            if (entryBuffer === null) {
                updatedEntry = nodeEntryUtils.init(ZERO_WK, nodeRoleUtils.NodeRole.READER, amount.value);
            } else {
                const entry = nodeEntryUtils.decode(entryBuffer);
                if (entry === null) {
                    return this._failApply("Settlement recipient account is invalid.");
                }
                const balance = toBalance(entry.balance);
                if (balance === null) {
                    return this._failApply("Settlement recipient balance is invalid.");
                }
                const updatedBalance = balance.add(amount);
                if (updatedBalance === null) {
                    return this._failApply("Settlement recipient balance overflow.");
                }
                updatedEntry = updatedBalance.update(entryBuffer);
            }
            if (!isBufferValid(updatedEntry, NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to credit settlement recipient.");
            }
            changes.push(putChange(address, updatedEntry));
        }

        changes.push(putChange(escrowKey, settlement.claimedEscrowEntry));
        changes.push(putChange(claimTxHashHex, node.value));
        return this._successApply(changes, `HTLC claim operation: ${claimTxHashHex} has been appended.`);
    }
};
