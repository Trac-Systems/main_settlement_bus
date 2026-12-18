import b4a from 'b4a';
import { BATCH_SIZE, OperationType } from '../../../utils/constants.js';
import { safeDecodeApplyOperation } from '../../../codecs/apply/applyOperationCodec.js';
import transactionUtils, { Status } from '../utils/transaction.js';
import { ChangeType, validChanges } from './ApplyChanges.js';

const OVERSIZED_BATCH_PENALTY_MULTIPLIER = BATCH_SIZE;

export const applyDispatcher = baseState => class extends /** @type {ApplyBase} */ (baseState) {

    async _apply(nodes, view, base) {
        const batch = view.batch();
        const postApplyEvents = [];

        try {
            await this._applyNodes(nodes, view, base, batch, postApplyEvents);
            await batch.flush();
        } finally {
            await batch.close();
        }

        if (postApplyEvents.length !== 0) {
            try {
                this._stateEventQueue.enqueue(postApplyEvents, view.core.length);
            } catch (error) {
                this._safeLogApply('StateEventQueue', `Failed to queue post apply events: ${String(error)}`);
            }
        }
    }

    async _applyNodes(nodes, view, base, batch, postApplyEvents) {
        const batchInvoker = nodes[0].from.key;

        if (nodes.length > BATCH_SIZE) {
            await this._validatorPenaltyApply(batchInvoker, batch, base, OVERSIZED_BATCH_PENALTY_MULTIPLIER, postApplyEvents);
            return;
        }

        let invalidOperations = 0;

        for (const node of nodes) {

            if (b4a.byteLength(node.value) > transactionUtils.MAXIMUM_OPERATION_PAYLOAD_SIZE) {
                this._safeLogApply("Node payload exceeds the maximum operation payload size.", node.from.key)
                invalidOperations++;
                continue;
            }

            const op = safeDecodeApplyOperation(node.value);

            if (!op) {
                this._safeLogApply("Failed to decode operation.", node.from.key)
                invalidOperations++;
                continue;
            }

            const handler = this._getApplyOperationHandler(op.type);

            if (handler) {
                const result = await handler(op, view, base, node, batch);
                const status = await this._applyPreparedOperation(result, op.type, node.from.key, batch, base, postApplyEvents);
                if (status === Status.FAILURE) {
                    invalidOperations++;
                } else if (status === Status.IGNORE) {
                    continue;
                } else if (status !== Status.SUCCESS) {
                    this._safeLogApply(`Unknown operation status: ${status}`, node.from.key);
                    invalidOperations++;
                }
            } else {
                this._safeLogApply(`Unknown operation type: ${op.type}`, node.from.key)
                invalidOperations++;
            }
        }
        if (invalidOperations > 0) {
            await this._validatorPenaltyApply(batchInvoker, batch, base, invalidOperations, postApplyEvents);
            this._safeLogApply(`Applied with ${invalidOperations} invalid operations.`)
        }
    }

    async _validatorPenaltyApply(writingKey, batch, base, invalidOperations, postApplyEvents) {
        const result = await this._prepareValidatorPenalty(writingKey, batch, invalidOperations);
        return this._applyPreparedOperation(result, 'ValidatorPenalty', writingKey, batch, base, postApplyEvents);
    }

    async _applyPreparedOperation(result, type, writingKey, batch, base, postApplyEvents) {
        if (result?.status !== Status.SUCCESS) {
            if (result?.reason) this._safeLogApply(type, result.reason, writingKey);
            return result?.status;
        }

        if (!validChanges(result.changes)) {
            this._safeLogApply(type, 'Invalid prepared changes.', writingKey);
            return Status.FAILURE;
        }

        await this._commitPreparedOperation(result.changes, batch, base, postApplyEvents);
        if (result.log) console.info(result.log);
        return Status.SUCCESS;
    }

    /**
     * Stage one validated plan in order. A commit error must reach Autobase because
     * the batch and membership may already contain part of this operation.
     * @param {import('./SharedApply.js').PreparedOperation['changes']} changes
     * @param {{ put(key: string, value: Buffer): Promise<void> }} batch
     * @param {{ addWriter(key: Buffer, options: { isIndexer: boolean }): Promise<void>,
     *           removeWriter(key: Buffer): Promise<void> }} base
     * @param {Array<{type: string, args?: unknown[]}>} postApplyEvents
     */
    async _commitPreparedOperation(changes, batch, base, postApplyEvents) {
        for (const change of changes) {
            switch (change.type) {
                case ChangeType.PUT:
                    await batch.put(change.key, change.value);
                    break;
                case ChangeType.ADD_WRITER:
                    await base.addWriter(change.key, { isIndexer: change.isIndexer });
                    break;
                case ChangeType.REMOVE_WRITER:
                    await base.removeWriter(change.key);
                    break;
                case ChangeType.QUEUE_EVENT:
                    postApplyEvents.push(change.event);
                    break;
            }
        }
    }

    _getApplyOperationHandler(type) {
        const handlers = {
            [OperationType.BALANCE_INITIALIZATION]: this._handleApplyInitializeBalanceOperation.bind(this),
            [OperationType.DISABLE_INITIALIZATION]: this._handleApplyDisableBalanceInitializationOperation.bind(this),
            [OperationType.ADD_ADMIN]: this._handleApplyAddAdminOperation.bind(this),
            [OperationType.APPEND_WHITELIST]: this._handleApplyAppendWhitelistOperation.bind(this),
            [OperationType.ADD_WRITER]: this._handleApplyAddWriterOperation.bind(this),
            [OperationType.REMOVE_WRITER]: this._handleApplyRemoveWriterOperation.bind(this),
            [OperationType.ADMIN_RECOVERY]: this._handleApplyAdminRecoveryOperation.bind(this),
            [OperationType.ADD_INDEXER]: this._handleApplyAddIndexerOperation.bind(this),
            [OperationType.REMOVE_INDEXER]: this._handleApplyRemoveIndexerOperation.bind(this),
            [OperationType.BAN_VALIDATOR]: this._handleApplyBanValidatorOperation.bind(this),
            [OperationType.BOOTSTRAP_DEPLOYMENT]: this._handleApplyBootstrapDeploymentOperation.bind(this),
            [OperationType.TX]: this._handleApplyTxOperation.bind(this),
            [OperationType.TRANSFER]: this._handleApplyTransferOperation.bind(this),
            [OperationType.SET_EPOCH]: this._handleApplySetEpochOperation.bind(this),
            [OperationType.SET_GENESIS_EPOCH]: this._handleApplySetGenesisEpoch.bind(this),
            [OperationType.SET_CONSENSUS_CONFIG]: this._handleApplySetConsensusConfig.bind(this),
            [OperationType.HTLC_LOCK]: this._handleApplyHtlcLockOperation.bind(this),
            [OperationType.HTLC_CLAIM]: this._handleApplyHtlcClaimOperation.bind(this),
            [OperationType.HTLC_REFUND]: this._handleApplyHtlcRefundOperation.bind(this),
        };
        return handlers[type] || null;
    }
};

/**
 * @template {(baseState: any) => new (...args: any[]) => any} Mixin
 * @typedef {InstanceType<ReturnType<Mixin>>} MixinMethods
 */

/**
 * State.js composes these mixins at runtime. Reference their methods directly
 * so editors can resolve each handler without exposing StateApi to apply.
 *
 * @typedef {MixinMethods<typeof import('./SharedApply.js').sharedApply> &
 *     MixinMethods<typeof import('./initialization/handleApplyInitializeBalanceOperation.js').handleApplyInitializeBalanceOperation> &
 *     MixinMethods<typeof import('./initialization/handleApplyDisableBalanceInitializationOperation.js').handleApplyDisableBalanceInitializationOperation> &
 *     MixinMethods<typeof import('./admin/handleApplyAddAdminOperation.js').handleApplyAddAdminOperation> &
 *     MixinMethods<typeof import('./admin/handleApplyAppendWhitelistOperation.js').handleApplyAppendWhitelistOperation> &
 *     MixinMethods<typeof import('./membership/handleApplyAddWriterOperation.js').handleApplyAddWriterOperation> &
 *     MixinMethods<typeof import('./membership/handleApplyRemoveWriterOperation.js').handleApplyRemoveWriterOperation> &
 *     MixinMethods<typeof import('./admin/handleApplyAdminRecoveryOperation.js').handleApplyAdminRecoveryOperation> &
 *     MixinMethods<typeof import('./membership/handleApplyAddIndexerOperation.js').handleApplyAddIndexerOperation> &
 *     MixinMethods<typeof import('./membership/handleApplyRemoveIndexerOperation.js').handleApplyRemoveIndexerOperation> &
 *     MixinMethods<typeof import('./membership/handleApplyBanValidatorOperation.js').handleApplyBanValidatorOperation> &
 *     MixinMethods<typeof import('./deployments/handleApplyBootstrapDeploymentOperation.js').handleApplyBootstrapDeploymentOperation> &
 *     MixinMethods<typeof import('./transactions/handleApplyTxOperation.js').handleApplyTxOperation> &
 *     MixinMethods<typeof import('./transactions/handleApplyTransferOperation.js').handleApplyTransferOperation> &
 *     MixinMethods<typeof import('./consensus/handleApplySetEpochOperation.js').handleApplySetEpochOperation> &
 *     MixinMethods<typeof import('./consensus/handleApplySetGenesisEpoch.js').handleApplySetGenesisEpoch> &
 *     MixinMethods<typeof import('./consensus/handleApplySetConsensusConfig.js').handleApplySetConsensusConfig> &
 *     MixinMethods<typeof import('./htlc/handleApplyHtlcLockOperation.js').handleApplyHtlcLockOperation> &
 *     MixinMethods<typeof import('./htlc/handleApplyHtlcClaimOperation.js').handleApplyHtlcClaimOperation> &
 *     MixinMethods<typeof import('./htlc/handleApplyHtlcRefundOperation.js').handleApplyHtlcRefundOperation>} ApplyMethods
 * @typedef {new (...args: any[]) => ApplyMethods} ApplyBase
 */
