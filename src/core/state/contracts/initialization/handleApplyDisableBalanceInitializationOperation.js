import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, NULL_BUFFER, safeWriteUInt32BE } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyDisableBalanceInitializationOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyDisableBalanceInitializationOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateCoreAdminOperation(op)) {
            return this._failApply("Schema validation failed.");
        }

        // Entry has been disabled so there is nothing to do
        if (await this._isApplyInitalizationDisabled(batch)) {
            return this._failApply("Balance initialization already disabled.");
        }

        // Extract and validate the network address
        const adminAddressBuffer = op.address;
        const adminAddressString = addressUtils.bufferToAddress(adminAddressBuffer, this._config.addressPrefix);
        if (adminAddressString === null) {
            return this._failApply("Failed to validate requester address.");
        }

        // Validate requester admin public key
        const requesterAdminPublicKey = tracCryptoApi.address.decodeSafe(adminAddressString);
        if (b4a.equals(requesterAdminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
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
            op.cao.txv,
            op.cao.iw,
            op.cao.in,
            OperationType.DISABLE_INITIALIZATION
        );
        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(message);
        const txHashHexString = op.cao.tx.toString('hex');
        if (!b4a.equals(hash, op.cao.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        // Verify signature
        const isMessageVerified = tracCryptoApi.signature.verify(op.cao.is, hash, adminPublicKey);
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // Verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.cao.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        // Check if the operation has already been applied
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        const changes = [
            putChange(EntryType.INITIALIZATION, safeWriteUInt32BE(0)),
            putChange(txHashHexString, node.value)
        ];
        return this._successApply(changes);
    }
};
