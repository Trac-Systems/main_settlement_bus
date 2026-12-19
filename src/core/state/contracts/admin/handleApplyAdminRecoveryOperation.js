import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils, { setWritingKey } from '../../utils/nodeEntry.js';
import { BALANCE_FEE, PERCENT_75, toBalance } from '../../utils/balance.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

export const handleApplyAdminRecoveryOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyAdminRecoveryOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateRoleAccessOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // if transaction is not complete, do not process it.
        if (!Object.hasOwn(op.rao, "vs") || !Object.hasOwn(op.rao, "va") || !Object.hasOwn(op.rao, "vn")) {
            return this._failApply("Operation is not complete.");
        }

        // for additional security, nonces should be different.
        if (b4a.equals(op.rao.in, op.rao.vn)) {
            return this._failApply("Nonces should not be the same.");
        }

        // addresses should be different.
        if (b4a.equals(op.address, op.rao.va)) {
            return this._failApply("Addresses should be different.");
        }

        // signatures should be different.
        if (b4a.equals(op.rao.is, op.rao.vs)) {
            return this._failApply("Signatures should be different.");
        }

        // Extract and validate the requester address and pubkey
        const requesterAdminAddressBuffer = op.address;
        const requesterAdminAddressString = addressUtils.bufferToAddress(requesterAdminAddressBuffer, this._config.addressPrefix);
        if (requesterAdminAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        const requesterAdminPublicKey = tracCryptoApi.address.decodeSafe(requesterAdminAddressString);
        if (b4a.equals(requesterAdminPublicKey, NULL_BUFFER)) {
            return this._failApply("Error while decoding requester public key.");
        }

        // recreate requester message
        const requesterMessage = createMessage(
            this._config.networkId,
            op.rao.txv,
            op.rao.iw,
            op.rao.in,
            OperationType.ADMIN_RECOVERY
        );

        if (requesterMessage.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(requesterMessage);
        if (!b4a.equals(hash, op.rao.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        // verify requester signature
        const isRequesterMessageVerified = tracCryptoApi.signature.verify(op.rao.is, op.rao.tx, requesterAdminPublicKey);
        const txHashHexString = op.rao.tx.toString('hex');
        if (!isRequesterMessageVerified) {
            return this._failApply("Failed to verify requester message signature.");
        }

        // Extract and validate the validator address and pubkey
        const validatorAddress = op.rao.va;
        const validatorAddressString = addressUtils.bufferToAddress(validatorAddress, this._config.addressPrefix);
        if (validatorAddressString === null) {
            return this._failApply("Failed to validate validator address.");
        }

        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
        if (b4a.equals(validatorPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode validator public key.");
        }

        // recreate validator message
        const validatorMessage = createMessage(
            this._config.networkId,
            op.rao.tx,
            op.rao.vn,
            OperationType.ADMIN_RECOVERY
        );

        if (validatorMessage.length === 0) {
            return this._failApply("Failed to verify validator message signature.");
        }

        // verify validator signature
        const validatorHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
        const isValidatorMessageVerified = tracCryptoApi.signature.verify(op.rao.vs, validatorHash, validatorPublicKey);
        if (!isValidatorMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // Recovery requires a previously unregistered writer key.
        const writerKeyHex = op.rao.iw.toString('hex');
        const registeredOwner = await this._getRegisteredWriterKeyApply(batch, writerKeyHex);
        if (registeredOwner !== null) {
            return this._failApply("Writer key already exists.");
        }

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }
        if (!b4a.equals(op.rao.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const validatorEntryBuffer = await this._getEntryApply(validatorAddressString, batch);

        // Validator consistency checks
        const isValidatorValid = await this._isValidatorValidApply(validatorEntryBuffer, node, op);
        if (!isValidatorValid) {
            return this._failApply("Validator consistency check failed.");
        }

        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        const decodedAdminEntry = adminEntryUtils.decode(adminEntry, this._config.addressPrefix);

        if (decodedAdminEntry === null) {
            return this._failApply("Failed to decode admin entry.");
        }

        const publicKeyAdminEntry = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (!b4a.equals(requesterAdminPublicKey, publicKeyAdminEntry)) {
            return this._failApply("Admin public key does not match the node public key.");
        }

        // A replay of ADMIN_RECOVERY counts as an invalid operation.
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        const isOldWkInIndexerList = await this._isWriterKeyInIndexerListApply(decodedAdminEntry.wk, base);
        if (!isOldWkInIndexerList) {
            return this._failApply("Old writer key is not in indexer list.");
        }

        // Update admin entry with new writing key
        const newAdminEntry = adminEntryUtils.encode(requesterAdminAddressBuffer, op.rao.iw, this._config.addressPrefix);
        if (!isBufferValid(newAdminEntry, requesterAdminAddressBuffer.length + op.rao.iw.length)) {
            return this._failApply("Invalid admin entry.");
        }

        // Update node entry of the admin with new writing key
        const adminNodeEntry = await this._getEntryApply(requesterAdminAddressString, batch);
        const newAdminNodeEntry = setWritingKey(adminNodeEntry, op.rao.iw);

        const isNewWkInIndexerList = await this._isWriterKeyInIndexerListApply(op.rao.iw, base);
        if (isNewWkInIndexerList === null) {
            return this._failApply("Failed to verify indexer list.");
        }
        if (isNewWkInIndexerList) {
            return this._failApply("New writer key is already in indexer list.");
        }

        // charging fee from the requester (admin)
        const decodedAdminNodeEntry = nodeEntryUtils.decode(newAdminNodeEntry);
        if (decodedAdminNodeEntry === null) {
            return this._failApply("Failed to decode node entry.");
        }

        const adminBalance = toBalance(decodedAdminNodeEntry.balance);
        if (adminBalance === null) {
            return this._failApply("Invalid admin balance.");
        }

        if (!adminBalance.greaterThanOrEquals(BALANCE_FEE)) {
            return this._ignoreApply("Insufficient admin balance.");
        }

        const updatedAdminBalance = adminBalance.sub(BALANCE_FEE);
        if (updatedAdminBalance === null) {
            return this._failApply("Failed to apply fee.");
        }

        const chargedAdminEntry = updatedAdminBalance.update(newAdminNodeEntry);
        if (!isBufferValid(chargedAdminEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update admin balance.");
        }

        // Reward logic
        const validatorNodeEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (validatorNodeEntry === null) {
            return this._failApply("Invalid validator node entry.");
        }

        const validatorBalance = toBalance(validatorNodeEntry.balance);
        if (validatorBalance === null) {
            return this._failApply("Invalid validator balance.");
        }

        const newValidatorBalance = validatorBalance.add(BALANCE_FEE.percentage(PERCENT_75));
        if (newValidatorBalance === null) {
            return this._failApply("Failed to transfer fee to validator.");
        }

        const updatedValidatorNodeEntry = newValidatorBalance.update(validatorEntryBuffer);
        if (!isBufferValid(updatedValidatorNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update validator balance.");
        }

        // Autobase cannot remove the last indexer, even during a key rotation.
        if (base.system.indexers.length === 1) {
            return this._failApply("Cannot remove the last indexer.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            { type: ChangeType.REMOVE_WRITER, key: decodedAdminEntry.wk },
            { type: ChangeType.ADD_WRITER, key: op.rao.iw, isIndexer: true },
            putChange(EntryType.WRITER_ADDRESS + writerKeyHex, op.address),
            putChange(EntryType.ADMIN, newAdminEntry),
            putChange(requesterAdminAddressString, chargedAdminEntry),
            putChange(validatorAddressString, updatedValidatorNodeEntry),
            putChange(txHashHexString, node.value)
        ];
        return this._successApply(changes, `Admin has been recovered addr:wk:tx - ${requesterAdminAddressString}:${writerKeyHex}:${txHashHexString}`);
    }
};
