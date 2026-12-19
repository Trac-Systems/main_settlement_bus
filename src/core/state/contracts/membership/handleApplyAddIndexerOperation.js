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

export const handleApplyAddIndexerOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyAddIndexerOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateAdminControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the requester address (admin)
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

        // Extract and validate pretending indexer address
        const pretendingAddressBuffer = op.aco.ia;
        const pretendingAddressString = addressUtils.bufferToAddress(pretendingAddressBuffer, this._config.addressPrefix);
        if (pretendingAddressString === null) {
            return this._failApply("Pretending indexer address is invalid.");
        }

        // Validate pretending indexer public key
        const pretendingPublicKey = tracCryptoApi.address.decodeSafe(pretendingAddressString);
        if (b4a.equals(pretendingPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode pretending indexer public key.");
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

        // Extract admin public key
        const adminPublicKey = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }

        // Admin consistency check
        if (!b4a.equals(adminPublicKey, requesterPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        // verify requester signature
        const message = createMessage(
            this._config.networkId,
            op.aco.txv,
            op.aco.ia,
            op.aco.in,
            OperationType.ADD_INDEXER
        );

        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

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

        const pretenderNodeEntry = await this._getEntryApply(pretendingAddressString, batch);
        if (pretenderNodeEntry === null) {
            return this._failApply("Failed to verify target indexer entry.");
        }

        const decodedPretenderNodeEntry = nodeEntryUtils.decode(pretenderNodeEntry);
        if (decodedPretenderNodeEntry === null) {
            return this._failApply("Failed to decode pretender indexer node entry.");
        }

        //check if node is allowed to become an indexer
        const isNodeWriter = nodeEntryUtils.isWriter(pretenderNodeEntry);
        const isNodeIndexer = nodeEntryUtils.isIndexer(pretenderNodeEntry);
        if (!isNodeWriter || isNodeIndexer) {
            return this._failApply("Node must be a writer, and cannot already be an indexer.");
        }

        //update node entry to indexer
        const updatedNodeEntry = nodeEntryUtils.setRole(pretenderNodeEntry, nodeRoleUtils.NodeRole.INDEXER);
        if (!isBufferValid(updatedNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update node role.");
        }

        // ensure that the node wk does not exist in the indexer list
        const indexerListHasWk = await this._isWriterKeyInIndexerListApply(decodedPretenderNodeEntry.wk, base);
        if (indexerListHasWk === null) {
            return this._failApply("Failed to verify indexer list.");
        }
        if (indexerListHasWk) {
            return this._failApply("Writer key already exists in indexer list.");
        }

        // charge fee from the admin (requester)
        const feeAmount = toBalance(transactionUtils.FEE);
        if (feeAmount === null) {
            return this._failApply("Invalid fee amount.");
        }

        const adminNodeEntryBuffer = await this._getEntryApply(requesterAddressString, batch);
        if (adminNodeEntryBuffer === null) {
            return this._failApply("Invalid requester node entry buffer.");
        }

        const adminNodeEntry = nodeEntryUtils.decode(adminNodeEntryBuffer);
        if (adminNodeEntry === null) {
            return this._failApply("Failed to decode requester node entry.");
        }

        const adminBalance = toBalance(adminNodeEntry.balance);
        if (adminBalance === null) {
            return this._failApply("Invalid admin balance.");
        }

        if (!adminBalance.greaterThanOrEquals(feeAmount)) {
            return this._failApply("Insufficient requester balance.");
        }

        // 100% fee charged from admin will be burned
        const newAdminBalance = adminBalance.sub(feeAmount);
        if (newAdminBalance === null) {
            return this._failApply("Failed to apply fee to requester balance.");
        }

        const updatedAdminNodeEntry = newAdminBalance.update(adminNodeEntryBuffer);
        if (!isBufferValid(updatedAdminNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update requester node.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            { type: ChangeType.REMOVE_WRITER, key: decodedPretenderNodeEntry.wk },
            { type: ChangeType.ADD_WRITER, key: decodedPretenderNodeEntry.wk, isIndexer: true },
            putChange(pretendingAddressString, updatedNodeEntry),
            putChange(requesterAddressString, updatedAdminNodeEntry),
            putChange(txHashHexString, node.value),
            { type: ChangeType.QUEUE_EVENT, event: { txHash: txHashHexString, type: CustomEventType.IS_INDEXER, args: [pretendingPublicKey] } }
        ];
        return this._successApply(changes, `Indexer added addr:wk:tx - ${pretendingAddressString}:${decodedPretenderNodeEntry.wk.toString('hex')}:${txHashHexString}`);
    }
};
