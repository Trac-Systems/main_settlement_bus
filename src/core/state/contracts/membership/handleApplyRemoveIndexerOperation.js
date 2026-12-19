import b4a from 'b4a';
import { CustomEventType, EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { BALANCE_FEE, toBalance } from '../../utils/balance.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

export const handleApplyRemoveIndexerOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyRemoveIndexerOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateAdminControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the requester address (admin)
        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // Validate requester public key (admin)
        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Error while decoding requester public key.");
        }

        // Extract and validate pretending indexer address
        const toRemoveAddressBuffer = op.aco.ia;
        const toRemoveAddressString = addressUtils.bufferToAddress(toRemoveAddressBuffer, this._config.addressPrefix);
        if (toRemoveAddressString === null) {
            return this._failApply("Target indexer address is invalid.");
        }

        const toRemoveAddressPublicKey = tracCryptoApi.address.decodeSafe(toRemoveAddressString);
        if (b4a.equals(toRemoveAddressPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode target indexer public key.");
        }

        // ensure that an admin invoked this operation
        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntry === null) {
            return this._failApply("Invalid admin entry.");
        }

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

        if (!b4a.equals(requesterPublicKey, adminPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        // The admin fee update would overwrite the role change on the same account.
        if (b4a.equals(toRemoveAddressPublicKey, adminPublicKey)) {
            return this._failApply("Admin cannot remove its own indexer role.");
        }

        // verify requester signature
        const message = createMessage(
            this._config.networkId,
            op.aco.txv,
            op.aco.ia,
            op.aco.in,
            OperationType.REMOVE_INDEXER
        );

        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }
        // compare hashes
        const hash = await tracCryptoApi.hash.blake3Safe(message);
        if (!b4a.equals(hash, op.aco.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isMessageVerified = tracCryptoApi.signature.verify(op.aco.is, hash, adminPublicKey);
        const txHashHexString = hash.toString('hex');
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

        // anti-replay attack
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        const toRemoveNodeEntry = await this._getEntryApply(toRemoveAddressString, batch);
        if (toRemoveNodeEntry === null) {
            return this._failApply("Failed to verify target indexer entry.");
        }

        const decodedNodeEntry = nodeEntryUtils.decode(toRemoveNodeEntry);
        if (decodedNodeEntry === null) {
            return this._failApply("Failed to decode target indexer node entry.");
        }

        // Check if the node entry is an indexer
        const isNodeIndexer = nodeEntryUtils.isIndexer(toRemoveNodeEntry);
        if (!isNodeIndexer) {
            return this._failApply("Node must be an indexer.");
        }

        //update node entry to writer
        const updatedNodeEntry = nodeEntryUtils.setRoleAndWriterKey(toRemoveNodeEntry, nodeRoleUtils.NodeRole.WRITER, decodedNodeEntry.wk);
        if (!isBufferValid(updatedNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update node role.");
        }

        // Ensure that the node is an indexer
        const indexerListHasWk = await this._isWriterKeyInIndexerListApply(decodedNodeEntry.wk, base);
        if (!indexerListHasWk) {
            return this._failApply("Writer key does not exist in indexer list.");
        }

        // Autobase refuses to remove the last active indexer.
        if (base.system.indexers.length === 1) {
            return this._failApply("Cannot remove the last indexer.");
        }

        // Charging fee from the admin (requester)
        const adminNodeEntry = await this._getEntryApply(requesterAddressString, batch);
        if (adminNodeEntry === null) {
            return this._failApply("Invalid requester node entry.");
        }

        const decodedAdminNodeEntry = nodeEntryUtils.decode(adminNodeEntry);
        if (decodedAdminNodeEntry === null) {
            return this._failApply("Failed to decode requester node entry.");
        }

        const adminBalance = toBalance(decodedAdminNodeEntry.balance);
        if (adminBalance === null) {
            return this._failApply("Invalid admin balance.");
        }

        if (!adminBalance.greaterThanOrEquals(BALANCE_FEE)) {
            return this._failApply("Insufficient requester balance.");
        }

        // 100% fee will be burned
        const newAdminBalance = adminBalance.sub(BALANCE_FEE);
        if (newAdminBalance === null) {
            return this._failApply("Failed to apply fee to requester balance.");
        }

        const updatedAdminNodeEntry = newAdminBalance.update(adminNodeEntry);
        if (!isBufferValid(updatedAdminNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update requester node.");
        }

        // Read the counter before changing Autobase membership. Keep the write order for replay.
        const writersIndex = await this._updateWritersIndex(batch);
        if (writersIndex === null) {
            return this._failApply("Cannot increment the writer count.");
        }
        const { length, incrementedLength } = writersIndex;

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            { type: ChangeType.REMOVE_WRITER, key: decodedNodeEntry.wk },
            { type: ChangeType.ADD_WRITER, key: decodedNodeEntry.wk, isIndexer: false },
            putChange(EntryType.WRITERS_INDEX + length, toRemoveAddressBuffer),
            putChange(EntryType.WRITERS_LENGTH, incrementedLength),
            putChange(toRemoveAddressString, updatedNodeEntry),
            putChange(requesterAddressString, updatedAdminNodeEntry),
            putChange(txHashHexString, node.value),
            { type: ChangeType.QUEUE_EVENT, event: { txHash: txHashHexString, type: CustomEventType.IS_NON_INDEXER, args: [toRemoveAddressPublicKey] } }
        ];
        return this._successApply(changes, `Indexer has been removed addr:wk:tx - ${toRemoveAddressString}:${decodedNodeEntry.wk.toString('hex')}:${txHashHexString}`);
    }
};
