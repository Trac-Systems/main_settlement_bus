import b4a from 'b4a';
import { OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import transactionUtils, { Status } from '../../utils/transaction.js';
import { PERCENT_25, PERCENT_50, toBalance } from '../../utils/balance.js';
import deploymentEntryUtils from '../../utils/deploymentEntry.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyTxOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyTxOperation(op, view, base, node, batch) {
        // ATTENTION: The sanitization should be done before ANY other check, otherwise we risk crashing
        if (!this._stateValidationSchema.validateTransactionOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }
        // reject transaction which is not complete
        if (!Object.hasOwn(op.txo, "vs") || !Object.hasOwn(op.txo, "va") || !Object.hasOwn(op.txo, "vn")) {
            return this._failApply("Operation is not complete.");
        }
        // reject if the validator signed their own transaction
        if (b4a.equals(op.address, op.txo.va)) {
            return this._failApply("Validator cannot sign its own transaction.");
        }
        // reject if the nonces are the same
        if (b4a.equals(op.txo.in, op.txo.vn)) {
            return this._failApply("Nonces should not be the same.");
        }
        // reject if the signatures are the same
        if (b4a.equals(op.txo.is, op.txo.vs)) {
            return this._failApply("Signatures should not be the same.");
        }
        // reject if the external bootstrap is the same as the network bootstrap
        if (b4a.equals(op.txo.bs, op.txo.mbs)) {
            return this._failApply("Network and external bootstrap cannot be the same.");
        }

        if (!b4a.equals(op.txo.mbs, this._config.bootstrap)) {
            return this._failApply("Declared MSB bootstrap is different than real MSB bootstrap.");
        }

        // validate invoker signature
        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Invalid requester address.");
        }

        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
        }

        const requesterMessage = createMessage(
            this._config.networkId,
            op.txo.txv,
            op.txo.iw,
            op.txo.ch,
            op.txo.bs,
            this._config.bootstrap,
            op.txo.in,
            OperationType.TX
        );
        if (requesterMessage.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const regeneratedTxHash = await tracCryptoApi.hash.blake3Safe(requesterMessage);
        if (!b4a.equals(regeneratedTxHash, op.txo.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isRequesterSignatureValid = tracCryptoApi.signature.verify(op.txo.is, op.txo.tx, requesterPublicKey); // tx contains already a nonce.
        if (!isRequesterSignatureValid) {
            return this._failApply("Failed to verify message signature.");
        }

        //second signature
        const validatorAddressBuffer = op.txo.va;
        const validatorAddressString = addressUtils.bufferToAddress(validatorAddressBuffer, this._config.addressPrefix);
        if (validatorAddressString === null) {
            return this._failApply("Invalid validator address.");
        }

        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
        if (b4a.equals(validatorPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode validator public key.");
        }

        // recreate validator message
        const validatorMessage = createMessage(
            this._config.networkId,
            op.txo.tx,
            op.txo.vn,
            OperationType.TX
        );

        if (validatorMessage.length === 0) {
            return this._failApply("Invalid validator message.");
        }

        const validatorMessageHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
        const isValidatorSignatureValid = tracCryptoApi.signature.verify(op.txo.vs, validatorMessageHash, validatorPublicKey);
        if (!isValidatorSignatureValid) {
            return this._failApply("Failed to verify validator message signature.");
        }

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.txo.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const validatorEntryBuffer = await this._getEntryApply(validatorAddressString, batch);

        // Validator consistency checks
        const isValidatorValid = await this._isValidatorValidApply(validatorEntryBuffer, node, op);
        if (!isValidatorValid) {
            return this._failApply("Validator consistency check failed.");
        }

        // anti-replay attack
        const hashHexString = op.txo.tx.toString('hex');
        const opEntry = await this._getEntryApply(hashHexString, batch);
        if (opEntry !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        // if user is performing a transaction on non-deployed bootstrap, then we need to reject it.
        // if deployment/<bootstrap> is not null then it means that the bootstrap is already deployed, and it should
        // point to payload, which is pointing to the txHash.
        const bootstrapHasBeenRegistered = await this._getDeploymentEntryApply(op.txo.bs.toString('hex'), batch);
        if (bootstrapHasBeenRegistered === null) {
            return this._failApply("Bootstrap has not been registered.");
        }

        // check the subnetwork creator address
        const deploymentEntry = deploymentEntryUtils.decode(bootstrapHasBeenRegistered, this._config.addressLength);
        if (deploymentEntry === null) {
            return this._failApply("Invalid deployment entry.");
        }

        const subnetworkCreatorAddressString = addressUtils.bufferToAddress(deploymentEntry.address, this._config.addressPrefix);
        if (subnetworkCreatorAddressString === null) {
            return this._failApply("Invalid subnet creator address.");
        }

        const feeAmount = toBalance(transactionUtils.FEE);
        if (feeAmount === null) {
            return this._failApply("Invalid fee amount.");
        }

        const transferFeeTxOperationResult = await this._transferFeeTxOperation(
            requesterAddressString,
            validatorAddressString,
            validatorEntryBuffer,
            subnetworkCreatorAddressString,
            feeAmount,
            batch,
            node
        );

        if (transferFeeTxOperationResult === null) {
            return this._failApply("Fee transfer operation failed completely.");
        }

        if (transferFeeTxOperationResult.status === Status.IGNORE) {
            return transferFeeTxOperationResult;
        }

        const { requesterEntry, validatorEntry, subnetworkCreatorEntry } = transferFeeTxOperationResult;
        if (!isBufferValid(requesterEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to process requester fee deduction.");
        }

        if (!isBufferValid(validatorEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to process validator fee reward.");
        }

        const changes = [
            putChange(requesterAddressString, requesterEntry),
            putChange(validatorAddressString, validatorEntry)
        ];
        // A creator who is also the requester or validator has no separate credit.
        if (subnetworkCreatorEntry !== null) {
            if (!isBufferValid(subnetworkCreatorEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to process subnetwork creator fee reward.");
            }
            changes.push(putChange(subnetworkCreatorAddressString, subnetworkCreatorEntry));
        }
        changes.push(putChange(hashHexString, node.value));
        return this._successApply(changes, `Subnetwork TX operation: ${hashHexString} has been appended.`);
    }

    async _transferFeeTxOperation(requesterAddressString, validatorAddressString, validatorEntryBuffer, subnetworkCreatorAddressString, feeAmount, batch, node) {
        if (!requesterAddressString ||
            !validatorAddressString ||
            !validatorEntryBuffer ||
            !subnetworkCreatorAddressString ||
            !feeAmount ||
            !batch ||
            !node
        ) {
            this._safeLogApply("transferFeeTxOperation", "Invalid incoming data.", node.from.key)
            return null;
        }

        // case when requester is also the validator is not possible.
        // charge fee from the requester
        const requesterNodeEntryBuffer = await this._getEntryApply(requesterAddressString, batch);
        if (requesterNodeEntryBuffer === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid requester node entry buffer.", node.from.key)
            return null;
        }

        const requesterNodeEntry = nodeEntryUtils.decode(requesterNodeEntryBuffer);
        if (requesterNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid requester node entry, can not to decode.", node.from.key)
            return null;
        }

        const requesterBalance = toBalance(requesterNodeEntry.balance);
        if (requesterBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid requester balance.", node.from.key)
            return null;
        }

        if (!requesterBalance.greaterThanOrEquals(feeAmount)) {
            this._safeLogApply("transferFeeTxOperation", "Insufficient requester balance to pay fee.", node.from.key)
            return this._ignoreApply("Fee transfer operation skipped.");
        }

        const newRequesterBalance = requesterBalance.sub(feeAmount);
        if (newRequesterBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to deduct fee from requester balance.", node.from.key)
            return null;
        }

        const updatedRequesterNodeEntry = newRequesterBalance.update(requesterNodeEntryBuffer);
        if (updatedRequesterNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to update requester node balance.", node.from.key)
            return null;
        }

        // Validator always gets 50% of the fee by the base

        const validatorNodeEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (validatorNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid validator node entry, can not to decode.", node.from.key)
            return null;
        }

        const validatorBalance = toBalance(validatorNodeEntry.balance);
        if (validatorBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid validator balance.", node.from.key)
            return null;
        }

        const newValidatorBalance = validatorBalance.add(feeAmount.percentage(PERCENT_50));
        if (newValidatorBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to add fee to validator balance.", node.from.key)
            return null;
        }

        const updatedValidatorNodeEntry = newValidatorBalance.update(validatorEntryBuffer);
        if (updatedValidatorNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to update validator node balance.", node.from.key)
            return null;
        }

        // If requester is the subnetwork creator:
        // 1. Validator got 50%
        // 2. Other 50% is burned
        // 3. No additional reward for bootstrap deployer
        if (requesterAddressString === subnetworkCreatorAddressString) {
            return {
                requesterEntry: updatedRequesterNodeEntry,
                validatorEntry: updatedValidatorNodeEntry,
                subnetworkCreatorEntry: null
            };
        }

        // If validator is also the bootstrap deployer:
        // 1. Gets 75% total (50% as validator + 25% as bootstrap deployer)
        // 2. 25% is burned
        if (validatorAddressString === subnetworkCreatorAddressString) {
            // We already added 50% as validator fee, now add only the additional 25%
            const newValidatorBalanceWithBonus = newValidatorBalance.add(feeAmount.percentage(PERCENT_25));
            if (newValidatorBalanceWithBonus === null) {
                this._safeLogApply("transferFeeTxOperation", "Failed to add bonus fee to validator balance.", node.from.key)
                return null;
            }

            const updatedValidatorNodeEntryWithBonus = newValidatorBalanceWithBonus.update(validatorEntryBuffer);
            if (updatedValidatorNodeEntryWithBonus === null) {
                this._safeLogApply("transferFeeTxOperation", "Failed to update validator node balance with bonus.", node.from.key)
                return null;
            }

            return {
                requesterEntry: updatedRequesterNodeEntry,
                validatorEntry: updatedValidatorNodeEntryWithBonus,
                subnetworkCreatorEntry: null
            };
        }

        // Normal case (validator is not the bootstrap deployer):
        // 1. Validator got 50%
        // 2. Bootstrap deployer gets 25%
        // 3. 25% is burned
        const subnetworkCreatorNodeEntryBuffer = await this._getEntryApply(subnetworkCreatorAddressString, batch);
        if (subnetworkCreatorNodeEntryBuffer === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid subnetwork creator -  it does not exists", node.from.key)
            return null;
        }

        const subnetworkCreatorNodeEntry = nodeEntryUtils.decode(subnetworkCreatorNodeEntryBuffer);
        if (subnetworkCreatorNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid subnetwork creator node entry, can not to decode.", node.from.key)
            return null;
        }

        const subnetworkCreatorBalance = toBalance(subnetworkCreatorNodeEntry.balance);
        if (subnetworkCreatorBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Invalid subnetwork creator balance.", node.from.key)
            return null;
        }

        const newSubnetworkCreatorBalance = subnetworkCreatorBalance.add(feeAmount.percentage(PERCENT_25));
        if (newSubnetworkCreatorBalance === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to add fee to subnetwork creator balance.", node.from.key)
            return null;
        }

        const updatedSubnetworkCreatorNodeEntry = newSubnetworkCreatorBalance.update(subnetworkCreatorNodeEntryBuffer);
        if (updatedSubnetworkCreatorNodeEntry === null) {
            this._safeLogApply("transferFeeTxOperation", "Failed to update subnetwork creator node balance.", node.from.key)
            return null;
        }

        return {
            requesterEntry: updatedRequesterNodeEntry,
            validatorEntry: updatedValidatorNodeEntry,
            subnetworkCreatorEntry: updatedSubnetworkCreatorNodeEntry
        };
    }
};
