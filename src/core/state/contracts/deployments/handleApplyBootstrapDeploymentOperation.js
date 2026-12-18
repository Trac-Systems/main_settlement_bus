import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import transactionUtils from '../../utils/transaction.js';
import { PERCENT_75, toBalance } from '../../utils/balance.js';
import deploymentEntryUtils from '../../utils/deploymentEntry.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyBootstrapDeploymentOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyBootstrapDeploymentOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateBootstrapDeploymentOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }
        // if transaction is not complete, do not process it.
        if (!Object.hasOwn(op.bdo, "vs") || !Object.hasOwn(op.bdo, "va") || !Object.hasOwn(op.bdo, "vn")) {
            return this._failApply("Operation is not complete.");
        }
        // do not allow to deploy bootstrap deployment on the same bootstrap.
        if (b4a.equals(op.bdo.bs, this._config.bootstrap)) {
            return this._failApply("Cannot deploy bootstrap on existing same bootstrap.");
        }
        // for additional security, nonces should be different.
        if (b4a.equals(op.bdo.in, op.bdo.vn)) {
            return this._failApply("Nonces should not be the same.");
        }
        // addresses should be different.
        if (b4a.equals(op.address, op.bdo.va)) {
            return this._failApply("Addresses should be different.");
        }
        // signatures should be different.
        if (b4a.equals(op.bdo.is, op.bdo.vs)) {
            return this._failApply("Signatures should be different.");
        }


        // validate requester signature
        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // validate requester public key
        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
        }

        // recreate requester message
        const requesterMessage = createMessage(
            this._config.networkId,
            op.bdo.txv,
            op.bdo.bs,
            op.bdo.ic,
            op.bdo.in,
            OperationType.BOOTSTRAP_DEPLOYMENT
        );

        if (requesterMessage.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        // ensure that tx is valid
        const regeneratedTxHash = await tracCryptoApi.hash.blake3Safe(requesterMessage);
        if (!b4a.equals(regeneratedTxHash, op.bdo.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isRequesterSignatureValid = tracCryptoApi.signature.verify(op.bdo.is, regeneratedTxHash, requesterPublicKey);
        if (!isRequesterSignatureValid) {
            return this._failApply("Failed to verify message signature.");
        }

        const bootstrapDeploymentHexString = op.bdo.bs.toString('hex');

        //validation of validator signature
        const validatorAddressBuffer = op.bdo.va;
        const validatorAddressString = addressUtils.bufferToAddress(validatorAddressBuffer, this._config.addressPrefix);
        if (validatorAddressString === null) {
            return this._failApply("Invalid validator address.");
        }

        // validate validator public key
        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
        if (b4a.equals(validatorPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode validator public key.");
        }

        // recreate validator message
        const validatorMessage = createMessage(
            this._config.networkId,
            op.bdo.tx,
            op.bdo.vn,
            OperationType.BOOTSTRAP_DEPLOYMENT
        );

        if (validatorMessage.length === 0) {
            return this._failApply("Invalid validator message.");
        }

        const validatorMessageHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);

        const isValidatorSignatureValid = tracCryptoApi.signature.verify(op.bdo.vs, validatorMessageHash, validatorPublicKey);
        if (!isValidatorSignatureValid) {
            return this._failApply("Failed to verify validator message signature.");
        }

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.bdo.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const validatorEntryBuffer = await this._getEntryApply(validatorAddressString, batch);

        // Validator consistency checks
        const isValidatorValid = await this._isValidatorValidApply(validatorEntryBuffer, node, op);
        if (!isValidatorValid) {
            return this._failApply("Validator consistency check failed.");
        }

        // anti-replay attack
        const hashHexString = op.bdo.tx.toString('hex');
        const opEntry = await this._getEntryApply(hashHexString, batch);
        if (opEntry !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        // If deployment already exists, do not process it again.
        const alreadyRegisteredBootstrap = await this._getDeploymentEntryApply(bootstrapDeploymentHexString, batch);
        if (alreadyRegisteredBootstrap !== null) {
            return this._ignoreApply("Bootstrap already registered.");
        }

        const deploymentEntry = deploymentEntryUtils.encode(op.bdo.tx, requesterAddressBuffer, this._config.addressPrefix);
        if (!isBufferValid(deploymentEntry, op.bdo.tx.length + requesterAddressBuffer.length)) {
            return this._failApply("Invalid deployment entry.");
        }

        const feeAmount = toBalance(transactionUtils.FEE);
        if (feeAmount === null) {
            return this._failApply("Invalid fee amount.");
        }

        // charge fee from the invoker
        const requesterNodeEntryBuffer = await this._getEntryApply(requesterAddressString, batch);
        if (requesterNodeEntryBuffer === null) {
            return this._failApply("Invalid requester node entry buffer.");
        }

        const requesterNodeEntry = nodeEntryUtils.decode(requesterNodeEntryBuffer);
        if (requesterNodeEntry === null) {
            return this._failApply("Invalid requester node entry.");
        }

        const requesterBalance = toBalance(requesterNodeEntry.balance);
        if (requesterBalance === null) {
            return this._failApply("Invalid requester balance.");
        }

        if (!requesterBalance.greaterThanOrEquals(feeAmount)) {
            return this._ignoreApply("Insufficient requester balance.");
        }

        const newRequesterBalance = requesterBalance.sub(feeAmount);
        if (newRequesterBalance === null) {
            return this._failApply("Failed to apply fee to requester.");
        }

        const updatedRequesterNodeEntry = newRequesterBalance.update(requesterNodeEntryBuffer);
        if (!isBufferValid(updatedRequesterNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update requester node balance.");
        }

        // reward validator for processing this transaction.
        const validatorNodeEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (validatorNodeEntry === null) {
            return this._failApply("Invalid validator node entry.");
        }

        const validatorBalance = toBalance(validatorNodeEntry.balance);
        if (validatorBalance === null) {
            return this._failApply("Invalid validator balance.");
        }

        const newValidatorBalance = validatorBalance.add(feeAmount.percentage(PERCENT_75));
        if (newValidatorBalance === null) {
            return this._failApply("Failed to transfer fee to validator.");
        }

        const updatedValidatorNodeEntry = newValidatorBalance.update(validatorEntryBuffer);
        if (!isBufferValid(updatedValidatorNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to update validator node balance.");
        }

        const changes = [
            putChange(EntryType.DEPLOYMENT + bootstrapDeploymentHexString, deploymentEntry),
            putChange(requesterAddressString, updatedRequesterNodeEntry),
            putChange(validatorAddressString, updatedValidatorNodeEntry),
            putChange(hashHexString, node.value)
        ];
        return this._successApply(changes, `Deployment operation: ${hashHexString} and deployment/${bootstrapDeploymentHexString} have been appended.`);
    }
};
