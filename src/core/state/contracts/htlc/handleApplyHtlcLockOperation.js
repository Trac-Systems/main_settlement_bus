import b4a from 'b4a';
import { EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH, OperationType, HTLC_MIN_LOCK_DURATION_EPOCHS, PUBLIC_KEY_LENGTH } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, isZeroBuffer } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import transactionUtils from '../../utils/transaction.js';
import { PERCENT_75, toBalance } from '../../utils/balance.js';
import * as escrowEntryUtils from '../../utils/escrowEntry.js';
import { createHtlcLockSigningMessage, verifyOrderedHtlcCosignerSignatures } from './lockAuthorization.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyHtlcLockOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyHtlcLockOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateHtlcLockOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        if (!Object.hasOwn(op.hlo, "vs") || !Object.hasOwn(op.hlo, "va") || !Object.hasOwn(op.hlo, "vn")) {
            return this._failApply("Operation is not complete.");
        }

        if (b4a.equals(op.address, op.hlo.va)) {
            return this._failApply("Validator cannot sign its own transaction.");
        }

        if (b4a.equals(op.hlo.in, op.hlo.vn)) {
            return this._failApply("Nonces should not be the same.");
        }

        if (b4a.equals(op.hlo.is, op.hlo.vs)) {
            return this._failApply("Signatures should not be the same.");
        }

        const lockerAddressString = addressUtils.bufferToAddress(op.address, this._config.addressPrefix);
        if (lockerAddressString === null) {
            return this._failApply("Locker address is invalid.");
        }

        const lockerPublicKey = tracCryptoApi.address.decodeSafe(lockerAddressString);
        if (
            !b4a.isBuffer(lockerPublicKey) ||
            lockerPublicKey.length !== PUBLIC_KEY_LENGTH ||
            isZeroBuffer(lockerPublicKey)
        ) {
            return this._failApply("Failed to decode locker public key.");
        }

        let lockerMessage;
        try {
            lockerMessage = createHtlcLockSigningMessage(
                this._config.networkId,
                op.address,
                op.hlo
            );
        } catch {
            return this._failApply("Invalid locker message.");
        }

        const regeneratedTxHash = await tracCryptoApi.hash.blake3Safe(lockerMessage);
        if (!isBufferValid(regeneratedTxHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash locker message.");
        }
        if (!b4a.equals(regeneratedTxHash, op.hlo.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        if (!tracCryptoApi.signature.verify(op.hlo.is, regeneratedTxHash, lockerPublicKey)) {
            return this._failApply("Failed to verify locker signature.");
        }

        if (!b4a.equals(lockerPublicKey, op.hlo.ss[0])) {
            return this._failApply("Signer zero does not match the locker.");
        }

        if (
            1 + op.hlo.cs.length < op.hlo.th[0] ||
            !verifyOrderedHtlcCosignerSignatures(op.hlo.cs, op.hlo.tx, op.hlo.ss)
        ) {
            return this._failApply("HTLC cosigner authorization is invalid.");
        }

        const validatorAddressString = addressUtils.bufferToAddress(op.hlo.va, this._config.addressPrefix);
        if (validatorAddressString === null) {
            return this._failApply("Validator address is invalid.");
        }

        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
        if (
            !b4a.isBuffer(validatorPublicKey) ||
            validatorPublicKey.length !== PUBLIC_KEY_LENGTH ||
            isZeroBuffer(validatorPublicKey)
        ) {
            return this._failApply("Failed to decode validator public key.");
        }

        const validatorMessage = createMessage(
            this._config.networkId,
            op.hlo.tx,
            op.hlo.vn,
            OperationType.HTLC_LOCK
        );
        if (validatorMessage.length === 0) {
            return this._failApply("Invalid validator message.");
        }

        const validatorMessageHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
        if (!isBufferValid(validatorMessageHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash validator message.");
        }
        if (!tracCryptoApi.signature.verify(op.hlo.vs, validatorMessageHash, validatorPublicKey)) {
            return this._failApply("Failed to verify validator signature.");
        }

        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }
        if (!b4a.equals(op.hlo.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const validatorEntryBuffer = await this._getEntryApply(validatorAddressString, batch);
        if (!await this._isValidatorValidApply(validatorEntryBuffer, node, op)) {
            return this._failApply("Validator consistency check failed.");
        }

        const lockIdHex = b4a.toString(op.hlo.tx, 'hex');
        const operationEntry = await this._getEntryApply(lockIdHex, batch);
        if (operationEntry !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        const escrowKey = EntryType.HTLC_ESCROW + lockIdHex;
        const existingEscrow = await this._getEntryApply(escrowKey, batch);
        if (existingEscrow !== null) {
            return this._failApply("HTLC escrow already exists.");
        }

        const currentEpochBuffer = await this._getEntryApply(EntryType.EPOCH_CURRENT, batch);
        if (!isBufferValid(currentEpochBuffer, EPOCH_BYTE_LENGTH)) {
            return this._failApply("Current epoch is not initialized or is invalid.");
        }

        const currentEpoch = currentEpochBuffer.readBigUInt64BE(0);
        const refundEpoch = op.hlo.re.readBigUInt64BE(0);
        if (refundEpoch < currentEpoch + HTLC_MIN_LOCK_DURATION_EPOCHS) {
            return this._ignoreApply("Refund epoch is below the minimum lock duration.");
        }

        const principal = toBalance(op.hlo.am);
        const surchargeFee = toBalance(op.hlo.fa);
        const networkFee = toBalance(transactionUtils.FEE);
        if (principal === null || surchargeFee === null || networkFee === null) {
            return this._failApply("Invalid HTLC or network fee amount.");
        }

        const escrowAmount = principal.add(surchargeFee);
        const totalDeductedAmount = escrowAmount?.add(networkFee) ?? null;
        if (escrowAmount === null || totalDeductedAmount === null) {
            return this._failApply("HTLC total amount overflow.");
        }

        const lockerEntryBuffer = await this._getEntryApply(lockerAddressString, batch);
        const lockerEntry = nodeEntryUtils.decode(lockerEntryBuffer);
        if (lockerEntry === null) {
            return this._failApply("Locker account does not exist or is invalid.");
        }

        const lockerBalance = toBalance(lockerEntry.balance);
        if (lockerBalance === null) {
            return this._failApply("Locker balance is invalid.");
        }
        if (!lockerBalance.greaterThanOrEquals(totalDeductedAmount)) {
            return this._ignoreApply("Insufficient locker balance.");
        }

        const updatedLockerBalance = lockerBalance.sub(totalDeductedAmount);
        const updatedLockerEntry = updatedLockerBalance?.update(lockerEntryBuffer) ?? null;
        if (!isBufferValid(updatedLockerEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update locker balance.");
        }

        const validatorEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        const validatorBalance = validatorEntry ? toBalance(validatorEntry.balance) : null;
        const validatorReward = networkFee.percentage(PERCENT_75);
        if (validatorBalance === null || validatorReward === null) {
            return this._failApply("Validator balance or reward is invalid.");
        }

        const updatedValidatorBalance = validatorBalance.add(validatorReward);
        const updatedValidatorEntry = updatedValidatorBalance?.update(validatorEntryBuffer) ?? null;
        if (!isBufferValid(updatedValidatorEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update validator balance.");
        }

        const escrowEntry = escrowEntryUtils.init({
            lockId: op.hlo.tx,
            lockerAddress: op.address,
            claimRecipientAddress: op.hlo.ca,
            refundRecipientAddress: op.hlo.ra,
            amount: op.hlo.am,
            additionalFeeAmount: op.hlo.fa,
            additionalFeeRecipientAddress: op.hlo.fr,
            hashLock: op.hlo.hl,
            refundEpoch: op.hlo.re,
            metadata: op.hlo.md,
        }, this._config.addressPrefix);
        if (escrowEntry.length === 0) {
            return this._failApply("Failed to encode HTLC escrow.");
        }

        const changes = [
            putChange(lockerAddressString, updatedLockerEntry),
            putChange(validatorAddressString, updatedValidatorEntry),
            putChange(escrowKey, escrowEntry),
            putChange(lockIdHex, node.value)
        ];
        return this._successApply(changes, `HTLC lock operation: ${lockIdHex} has been appended.`);
    }
};
