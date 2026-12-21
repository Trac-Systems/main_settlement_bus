import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER, ZERO_WK } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { toBalance } from '../../utils/balance.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyInitializeBalanceOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyInitializeBalanceOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateBalanceInitialization(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the requester network address
        const adminAddressBuffer = op.address;
        const adminAddressString = addressUtils.bufferToAddress(adminAddressBuffer, this._config.addressPrefix);
        if (adminAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // Verify requester admin public key
        const requesterAdminPublicKey = tracCryptoApi.address.decodeSafe(adminAddressString);
        if (b4a.equals(requesterAdminPublicKey, NULL_BUFFER)) {
            return this._failApply("Error while decoding requester public key.");
        }

        // Validate recipient address
        const recipientAddress = op.bio.ia;
        const recipientAddressString = addressUtils.bufferToAddress(recipientAddress, this._config.addressPrefix);
        if (recipientAddressString === null) {
            return this._failApply("Recipient address is invalid.");
        }

        // Validate recipient public key
        const recipientPublicKey = tracCryptoApi.address.decodeSafe(recipientAddressString);
        if (b4a.equals(recipientPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode recipient public key.");
        }

        // Verify that the amount is not zero
        const amount = toBalance(op.bio.am);
        if (amount === null) {
            return this._failApply("Invalid balance.");
        }

        // Entry has been disabled so there is nothing to do
        if (await this._isApplyInitalizationDisabled(batch)) {
            return this._failApply("Balance initialization is disabled.");
        }

        // Ensure that an admin invoked this operation
        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        const decodedAdminEntry = adminEntryUtils.decode(adminEntry, this._config.addressPrefix);

        if (decodedAdminEntry === null) {
            return this._failApply("Failed to decode admin entry.");
        }

        if (!this._isAdminApply(decodedAdminEntry, node)) {
            return this._failApply("Node is not allowed to perform this operation. (ADMIN ONLY)");
        }

        const adminPublicKey = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }

        // Admin consistency check
        if (!b4a.equals(adminPublicKey, requesterAdminPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        // Recreate requester message
        const message = createMessage(
            this._config.networkId,
            op.bio.txv,
            op.bio.ia,
            amount.value,
            op.bio.in,
            OperationType.BALANCE_INITIALIZATION
        );
        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(message);
        const txHashHexString = op.bio.tx.toString('hex');
        if (!b4a.equals(hash, op.bio.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        // Verify signature
        const isMessageVerified = tracCryptoApi.signature.verify(op.bio.is, hash, adminPublicKey);
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // Verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.bio.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        // Check if the operation has already been applied
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        let nodeEntry;
        const incomingAddressNodeEntryBuffer = await this._getEntryApply(recipientAddressString, batch);

        if (incomingAddressNodeEntryBuffer === null) {
            nodeEntry = nodeEntryUtils.init(ZERO_WK, nodeRoleUtils.NodeRole.READER, amount.value);
            if (!isBufferValid(nodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to initialize node entry.");
            }
        } else {
            nodeEntry = amount.update(incomingAddressNodeEntryBuffer);
            if (!isBufferValid(nodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to set node entry balance.");
            }
        }

        const changes = [
            putChange(recipientAddressString, nodeEntry),
            putChange(txHashHexString, node.value)
        ];
        return this._successApply(changes);
    }
};
