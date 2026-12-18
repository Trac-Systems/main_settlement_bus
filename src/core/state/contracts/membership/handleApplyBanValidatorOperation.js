import b4a from 'b4a';
import { CustomEventType, EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import transactionUtils from '../../utils/transaction.js';
import { toBalance } from '../../utils/balance.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

export const handleApplyBanValidatorOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyBanValidatorOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateAdminControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the network prefix from the node's address
        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // Validate requester public key
        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Error while decoding requester public key.");
        }

        // ensure that an admin invoked this operation
        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntry === null) {
            return this._failApply("Invalid admin entry.");
        }

        const decodedAdminEntry = adminEntryUtils.decode(adminEntry, this._config.addressPrefix);
        if (decodedAdminEntry === null) {
            return this._failApply("Failed to decode admin node entry.");
        }

        const adminPublicKey = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }

        if (!this._isAdminApply(decodedAdminEntry, node)) {
            return this._failApply("Node is not allowed to perform this operation. (ADMIN ONLY)");
        }

        // Admin consistency check
        if (!b4a.equals(adminPublicKey, requesterPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        // recreate requester message
        const message = createMessage(
            this._config.networkId,
            op.aco.txv,
            op.aco.ia,
            op.aco.in,
            OperationType.BAN_VALIDATOR
        );
        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        // compare hashes
        const regeneratedHash = await tracCryptoApi.hash.blake3Safe(message);
        if (!b4a.equals(regeneratedHash, op.aco.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isMessageVerified = tracCryptoApi.signature.verify(op.aco.is, regeneratedHash, adminPublicKey);
        const txHashHexString = regeneratedHash.toString('hex');
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.aco.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        // check if the operation has already been applied
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        // Extract and validate the node address to be banned
        const nodeToBeBannedAddressBuffer = op.aco.ia;
        const nodeToBeBannedAddressString = addressUtils.bufferToAddress(nodeToBeBannedAddressBuffer, this._config.addressPrefix);
        if (nodeToBeBannedAddressString === null) {
            return this._failApply("Failed to verify target node address.");
        }

        const targetPublicKey = tracCryptoApi.address.decodeSafe(nodeToBeBannedAddressString);
        if (b4a.equals(targetPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode target node public key.");
        }

        const toBanNodeEntry = await this._getEntryApply(nodeToBeBannedAddressString, batch);
        if (toBanNodeEntry === null) {
            return this._failApply("Failed to verify target node entry.");
        }

        const isWhitelisted = nodeEntryUtils.isWhitelisted(toBanNodeEntry);
        const isWriter = nodeEntryUtils.isWriter(toBanNodeEntry);
        const isIndexer = nodeEntryUtils.isIndexer(toBanNodeEntry);

        // Only whitelisted accounts and non-indexer writers can be banned.
        if ((!isWhitelisted && !isWriter) || isIndexer) {
            return this._failApply("Only writer/whitelisted node can be banned.");
        }

        const updatedToBanNodeEntry = nodeEntryUtils.setRole(toBanNodeEntry, nodeRoleUtils.NodeRole.READER);
        if (updatedToBanNodeEntry === null) {
            return this._failApply("Failed to update target node role.");
        }

        const decodedToBanNodeEntry = nodeEntryUtils.decode(updatedToBanNodeEntry);
        if (decodedToBanNodeEntry === null) {
            return this._failApply("Failed to decode target node entry.");
        }

        // charge fee from the admin
        const feeAmount = toBalance(transactionUtils.FEE);
        if (feeAmount === null) {
            return this._failApply("Invalid fee amount.");
        }

        const adminNodeEntryBuffer = await this._getEntryApply(requesterAddressString, batch);
        if (adminNodeEntryBuffer === null) {
            return this._failApply("Invalid admin node entry buffer.");
        }

        const adminNodeEntry = nodeEntryUtils.decode(adminNodeEntryBuffer);
        if (adminNodeEntry === null) {
            return this._failApply("Failed to verify admin node entry.");
        }

        const adminBalance = toBalance(adminNodeEntry.balance);
        if (adminBalance === null) {
            return this._failApply("Invalid admin balance");
        }

        if (!adminBalance.greaterThanOrEquals(feeAmount)) {
            return this._failApply("Insufficient admin balance.");
        }

        // 100% fee charged from admin will be burned
        const newAdminBalance = adminBalance.sub(feeAmount);
        if (newAdminBalance === null) {
            return this._failApply("Failed to apply fee to admin balance.");
        }

        const updatedAdminNodeEntry = newAdminBalance.update(adminNodeEntryBuffer);
        if (!isBufferValid(updatedAdminNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update admin node balance.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [];
        let finalNodeEntry = updatedToBanNodeEntry;
        if (isWriter) {
            finalNodeEntry = this._withdrawStakedBalanceApply(updatedToBanNodeEntry, node);
            if (!isBufferValid(finalNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to withdraw staked balance.");
            }
            changes.push({ type: ChangeType.REMOVE_WRITER, key: decodedToBanNodeEntry.wk });
        }

        changes.push(
            putChange(nodeToBeBannedAddressString, finalNodeEntry),
            putChange(requesterAddressString, updatedAdminNodeEntry),
            putChange(txHashHexString, node.value),
            { type: ChangeType.QUEUE_EVENT, event: { txHash: txHashHexString, type: CustomEventType.UNWRITABLE, args: [targetPublicKey] } }
        );
        return this._successApply(changes, `Node has been banned: addr:wk:tx - ${nodeToBeBannedAddressString}:${decodedToBanNodeEntry.wk.toString('hex')}:${txHashHexString}`);
    }
};
