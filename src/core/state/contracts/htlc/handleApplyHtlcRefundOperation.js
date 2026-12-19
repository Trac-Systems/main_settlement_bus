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

export const handleApplyHtlcRefundOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyHtlcRefundOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateHtlcRefundOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }
        if (!Object.hasOwn(op.hro, "vs") || !Object.hasOwn(op.hro, "va") || !Object.hasOwn(op.hro, "vn")) {
            return this._failApply("Operation is not complete.");
        }
        if (b4a.equals(op.address, op.hro.va)) {
            return this._failApply("Validator cannot sign its own transaction.");
        }
        if (b4a.equals(op.hro.in, op.hro.vn)) {
            return this._failApply("Nonces should not be the same.");
        }
        if (b4a.equals(op.hro.is, op.hro.vs)) {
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
            op.hro.txv,
            op.hro.li,
            op.hro.in,
            OperationType.HTLC_REFUND
        );
        if (message.length === 0) {
            return this._failApply("Invalid refund message.");
        }
        const txHash = await tracCryptoApi.hash.blake3Safe(message);
        if (!isBufferValid(txHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash refund message.");
        }
        if (!b4a.equals(txHash, op.hro.tx)) {
            return this._failApply("Refund transaction hash is invalid.");
        }
        if (!tracCryptoApi.signature.verify(op.hro.is, txHash, submitterPublicKey)) {
            return this._failApply("Refund submitter signature is invalid.");
        }

        const validatorAddress = addressUtils.bufferToAddress(op.hro.va, this._config.addressPrefix);
        if (validatorAddress === null) {
            return this._failApply("Validator address is invalid.");
        }
        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddress);
        if (!isBufferValid(validatorPublicKey, PUBLIC_KEY_LENGTH) || isZeroBuffer(validatorPublicKey)) {
            return this._failApply("Validator public key is invalid.");
        }
        const validatorMessage = createMessage(
            this._config.networkId,
            op.hro.tx,
            op.hro.vn,
            OperationType.HTLC_REFUND
        );
        if (validatorMessage.length === 0) {
            return this._failApply("Invalid validator message.");
        }
        const validatorHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
        if (!isBufferValid(validatorHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash validator message.");
        }
        if (!tracCryptoApi.signature.verify(op.hro.vs, validatorHash, validatorPublicKey)) {
            return this._failApply("Validator signature is invalid.");
        }
        const validatorEntry = await this._getEntryApply(validatorAddress, batch);
        if (!await this._isValidatorValidApply(validatorEntry, node, op)) {
            return this._failApply("Validator consistency check failed.");
        }

        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null || !b4a.equals(op.hro.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const refundTxHashHex = b4a.toString(op.hro.tx, 'hex');
        if (await this._getEntryApply(refundTxHashHex, batch) !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        const escrowKey = EntryType.HTLC_ESCROW + b4a.toString(op.hro.li, 'hex');
        const escrowBuffer = await this._getEntryApply(escrowKey, batch);
        if (escrowBuffer === null) {
            return this._failApply("HTLC escrow does not exist.");
        }
        const escrow = escrowEntryUtils.decode(escrowBuffer, this._config.addressPrefix);
        if (!escrow || !b4a.equals(escrow.lockId, op.hro.li)) {
            return this._failApply("HTLC escrow is invalid.");
        }
        if (escrow.status !== escrowEntryUtils.Status.PENDING) {
            return this._ignoreApply("HTLC escrow is already settled.");
        }

        const currentEpoch = await this._getEntryApply(EntryType.EPOCH_CURRENT, batch);
        if (!isBufferValid(currentEpoch, EPOCH_BYTE_LENGTH)) {
            return this._failApply("Current epoch is not initialized or is invalid.");
        }

        if (b4a.compare(currentEpoch, escrow.refundEpoch) < 0) {
            return this._ignoreApply("Refund epoch has not been reached.");
        }

        const settlement = escrowEntryUtils.makeRefund(escrowBuffer, currentEpoch, this._config.addressPrefix);
        if (settlement === null) {
            return this._failApply("HTLC refund transition is invalid.");
        }

        const recipientAddress = addressUtils.bufferToAddress(settlement.address, this._config.addressPrefix);
        if (recipientAddress === null || settlement.amount === null) {
            return this._failApply("Refund recipient or amount is invalid.");
        }

        const recipientEntryBuffer = await this._getEntryApply(recipientAddress, batch);
        let updatedRecipientEntry;
        if (recipientEntryBuffer === null) {
            updatedRecipientEntry = nodeEntryUtils.init(ZERO_WK, nodeRoleUtils.NodeRole.READER, settlement.amount.value);
        } else {
            const recipientEntry = nodeEntryUtils.decode(recipientEntryBuffer);
            if (recipientEntry === null) {
                return this._failApply("Refund recipient account is invalid.");
            }
            const recipientBalance = toBalance(recipientEntry.balance);
            if (recipientBalance === null) {
                return this._failApply("Refund recipient balance is invalid.");
            }
            const updatedBalance = recipientBalance.add(settlement.amount);
            if (updatedBalance === null) {
                return this._failApply("Refund recipient balance overflow.");
            }
            updatedRecipientEntry = updatedBalance.update(recipientEntryBuffer);
        }
        if (!isBufferValid(updatedRecipientEntry, NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to credit refund recipient.");
        }

        const changes = [
            putChange(recipientAddress, updatedRecipientEntry),
            putChange(escrowKey, settlement.refundedEscrowEntry),
            putChange(refundTxHashHex, node.value)
        ];
        return this._successApply(changes, `HTLC refund operation: ${refundTxHashHex} has been appended.`);
    }
};
