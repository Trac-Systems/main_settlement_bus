import b4a from 'b4a';
import { CustomEventType, OperationType } from '../../../../utils/constants.js';
import { isBufferValid } from '../../../../utils/buffer.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { BALANCE_FEE, PERCENT_75, toBalance } from '../../utils/balance.js';
import { Status } from '../../utils/transaction.js';
import { ChangeType, putChange } from '../ApplyChanges.js';
import { validateWriterOperation } from './validateWriterOperation.js';

/** @param {import('../SharedApply.js').SharedApplyBase} baseState */
export const handleApplyRemoveWriterOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyRemoveWriterOperation(op, view, base, node, batch) {
        const validation = await validateWriterOperation(this, OperationType.REMOVE_WRITER, op, base, node, batch);
        if (validation.status !== Status.SUCCESS) {
            return validation;
        }

        const { requesterAddressString, requesterPublicKey, validatorAddressString, validatorEntryBuffer, txHashHexString } = validation;

        const requesterNodeEntry = await this._getEntryApply(requesterAddressString, batch);
        if (requesterNodeEntry === null) {
            return this._failApply("Failed to remove writer. Failed to verify requester node entry.");
        }

        const decodedNodeEntry = nodeEntryUtils.decode(requesterNodeEntry);
        if (decodedNodeEntry === null) {
            return this._failApply("Failed to remove writer. Failed to decode requester node entry.");
        }

        if (decodedNodeEntry.isIndexer || !decodedNodeEntry.isWriter) {
            return this._failApply("Failed to remove writer. Node has to be a writer, and cannot be an indexer.");
        }

        // The key must match both the account and its registered owner.
        const writerKeyHex = op.rao.iw.toString('hex');
        const registeredOwner = await this._getRegisteredWriterKeyApply(batch, writerKeyHex);
        if (registeredOwner === null ||
            !b4a.equals(op.rao.iw, decodedNodeEntry.wk) ||
            !b4a.equals(registeredOwner, op.address)
        ) {
            return this._failApply("Failed to remove writer. Writer key must be registered, match node's current key, and belong to the requester.");
        }

        // Charging fee from the requester
        const requesterBalance = toBalance(decodedNodeEntry.balance);
        if (requesterBalance === null) {
            return this._failApply("Failed to remove writer. Invalid requester balance.");
        }

        if (!requesterBalance.greaterThanOrEquals(BALANCE_FEE)) {
            return this._ignoreApply("Insufficient requester balance. Remove writer operation ignored.");
        }

        const updatedBalance = requesterBalance.sub(BALANCE_FEE);
        if (updatedBalance === null) {
            return this._failApply("Failed to remove writer. Failed to apply fee to requester balance.");
        }

        // Downgrade role from WRITER to WHITELISTED and deduct the fee from the requester's balance
        const updatedNodeEntry = nodeEntryUtils.setRole(requesterNodeEntry, nodeRoleUtils.NodeRole.WHITELISTED);
        if (updatedNodeEntry === null) {
            return this._failApply("Failed to remove writer. Failed to update node entry role.");
        }
        const chargedNodeEntry = updatedBalance.update(updatedNodeEntry);
        if (chargedNodeEntry === null) {
            return this._failApply("Failed to remove writer. Failed to update node balance.");
        }

        // Reward the validator.
        const decodedValidatorEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (decodedValidatorEntry === null) {
            return this._failApply("Failed to remove writer. Failed to decode validator node entry.");
        }

        const validatorBalance = toBalance(decodedValidatorEntry.balance);
        if (validatorBalance === null) {
            return this._failApply("Failed to remove writer. Invalid validator balance.");
        }

        const validatorNewBalance = validatorBalance.add(BALANCE_FEE.percentage(PERCENT_75));
        if (validatorNewBalance === null) {
            return this._failApply("Failed to remove writer. Failed to transfer fee to validator balance.");
        }

        const updatedValidatorEntry = validatorNewBalance.update(validatorEntryBuffer);
        if (!isBufferValid(updatedValidatorEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to remove writer. Failed to update validator balance.");
        }

        const finalRequesterNodeEntry = this._withdrawStakedBalanceApply(chargedNodeEntry, node);
        if (!isBufferValid(finalRequesterNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to remove writer. Failed to unstake balance for writer.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            { type: ChangeType.REMOVE_WRITER, key: decodedNodeEntry.wk },
            putChange(requesterAddressString, finalRequesterNodeEntry),
            putChange(validatorAddressString, updatedValidatorEntry),
            putChange(txHashHexString, node.value),
            { type: ChangeType.QUEUE_EVENT, event: { txHash: txHashHexString, type: CustomEventType.UNWRITABLE, args: [requesterPublicKey] } }
        ];
        return this._successApply(changes, `Writer removed: addr:wk:tx - ${requesterAddressString}:${writerKeyHex}:${txHashHexString}`);
    }
};
