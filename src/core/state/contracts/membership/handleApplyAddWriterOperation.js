import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import { isBufferValid } from '../../../../utils/buffer.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { BALANCE_FEE, PERCENT_75, toBalance } from '../../utils/balance.js';
import { Status } from '../../utils/transaction.js';
import { ChangeType, putChange } from '../ApplyChanges.js';
import { validateWriterOperation } from './validateWriterOperation.js';

export const handleApplyAddWriterOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyAddWriterOperation(op, view, base, node, batch) {
        const validation = await validateWriterOperation(this, OperationType.ADD_WRITER, op, base, node, batch);
        if (validation.status !== Status.SUCCESS) {
            return validation;
        }

        const { requesterAddressString, validatorAddressString, validatorEntryBuffer, txHashHexString } = validation;

        const requesterNodeEntry = await this._getEntryApply(requesterAddressString, batch);
        if (requesterNodeEntry === null) {
            return this._failApply("Failed to add writer. Failed to verify requester node address.");
        }

        const decodedRequesterNodeEntry = nodeEntryUtils.decode(requesterNodeEntry);
        if (decodedRequesterNodeEntry === null) {
            return this._failApply("Failed to add writer. Failed to decode node entry.");
        }

        // Re-staking with a registered key requires both the original account and its current writer key.
        const writerKeyHex = op.rao.iw.toString('hex');
        const registeredOwner = await this._getRegisteredWriterKeyApply(batch, writerKeyHex);
        if (registeredOwner !== null) {
            const isCurrentWk = b4a.equals(decodedRequesterNodeEntry.wk, op.rao.iw);
            const isOwner = b4a.equals(registeredOwner, op.address);

            if (!isCurrentWk || !isOwner) {
                return this._failApply("Failed to add writer. Invalid writer key: either not owned by requester or different from assigned key.");
            }
        }

        const { isWhitelisted, isWriter, isIndexer } = decodedRequesterNodeEntry;
        if (isIndexer || isWriter || !isWhitelisted) {
            return this._failApply("Failed to add writer. Node must be whitelisted, and cannot be a writer or an indexer.");
        }

        // Charging fee from the requester
        const requesterBalance = toBalance(decodedRequesterNodeEntry.balance);
        if (requesterBalance === null) {
            return this._failApply("Failed to add writer. Invalid requester balance.");
        }

        if (!requesterBalance.greaterThanOrEquals(BALANCE_FEE)) {
            return this._ignoreApply("Insufficient requester balance. Add writer operation ignored.");
        }

        const updatedBalance = requesterBalance.sub(BALANCE_FEE); // Remove the fee
        if (updatedBalance === null) {
            return this._failApply("Failed to add writer. Failed to apply fee to requester balance.");
        }

        // Update the node entry to assign the writer role and deduct the fee from the requester's balance
        const updatedRoleRequesterNodeEntry = nodeEntryUtils.setRoleAndWriterKey(requesterNodeEntry, nodeRoleUtils.NodeRole.WRITER, op.rao.iw);
        if (updatedRoleRequesterNodeEntry === null) {
            return this._failApply("Failed to add writer. Failed to update node entry with a writer role.");
        }

        const chargedFeeRequesterNodeEntry = updatedBalance.update(updatedRoleRequesterNodeEntry);
        if (chargedFeeRequesterNodeEntry === null) {
            return this._failApply("Failed to add writer. Failed to update node balance.");
        }

        // Reward the validator.
        const decodedValidatorEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (decodedValidatorEntry === null) {
            return this._failApply("Failed to add writer. Failed to decode validator entry.");
        }

        const validatorBalance = toBalance(decodedValidatorEntry.balance);
        if (validatorBalance === null) {
            return this._failApply("Failed to add writer. Invalid validator balance.");
        }

        const updatedValidatorBalance = validatorBalance.add(BALANCE_FEE.percentage(PERCENT_75));
        if (updatedValidatorBalance === null) {
            return this._failApply("Failed to add writer. Failed to transfer fee to validator.");
        }

        const updatedValidatorEntry = updatedValidatorBalance.update(validatorEntryBuffer);
        if (!isBufferValid(updatedValidatorEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to add writer. Failed to update validator entry.");
        }

        const finalRequesterNodeEntry = this._stakeBalanceApply(chargedFeeRequesterNodeEntry, node);
        if (!isBufferValid(finalRequesterNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to add writer. Failed to stake balance for writer.");
        }

        const writersIndex = await this._updateWritersIndex(batch);
        if (writersIndex === null) {
            return this._failApply("Failed to add writer. Cannot increment the writer count.");
        }
        const { length, incrementedLength } = writersIndex;

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            { type: ChangeType.ADD_WRITER, key: op.rao.iw, isIndexer: false },
            putChange(requesterAddressString, finalRequesterNodeEntry)
        ];
        if (registeredOwner === null) {
            changes.push(putChange(EntryType.WRITER_ADDRESS + writerKeyHex, op.address));
        }
        changes.push(
            putChange(EntryType.WRITERS_INDEX + length, op.address),
            putChange(EntryType.WRITERS_LENGTH, incrementedLength),
            putChange(validatorAddressString, updatedValidatorEntry),
            putChange(txHashHexString, node.value)
        );

        return this._successApply(changes, `Writer has been added addr:wk:tx - ${requesterAddressString}:${writerKeyHex}:${txHashHexString}`);
    }
};
