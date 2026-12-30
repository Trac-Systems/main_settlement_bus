import ReadyResource from 'ready-resource';
import Autobase from 'autobase';
import { HardforkManager } from '../hardfork/HardforkManager.js';
import { releases } from '../hardfork/forks/index.js';
import Hyperbee from 'hyperbee';
import { ACK_INTERVAL, AUTOBASE_VALUE_ENCODING, CustomEventType, EventType, HYPERBEE_KEY_ENCODING, HYPERBEE_VALUE_ENCODING, TRAC_NAMESPACE } from '../../utils/constants.js';
import { sleep } from '../../utils/helpers.js';
import StateValidationSchema from './validators/StateValidationSchema.js';
import PQueue from 'p-queue';
import { StateEventQueue } from './StateEventQueue.js';
import { ConfirmationWatch } from './ConfirmationWatch.js';
import { VDFVerifier } from '../consensus/services/VDFVerifier.js';
import { stateApi } from './api/StateApi.js';
import { sharedApply } from './contracts/SharedApply.js';
import { applyDispatcher } from './contracts/ApplyDispatcher.js';

import { handleApplyInitializeBalanceOperation } from './contracts/initialization/handleApplyInitializeBalanceOperation.js';
import { handleApplyDisableBalanceInitializationOperation } from './contracts/initialization/handleApplyDisableBalanceInitializationOperation.js';
import { handleApplyAddAdminOperation } from './contracts/admin/handleApplyAddAdminOperation.js';
import { handleApplyAppendWhitelistOperation } from './contracts/admin/handleApplyAppendWhitelistOperation.js';
import { handleApplyAddWriterOperation } from './contracts/membership/handleApplyAddWriterOperation.js';
import { handleApplyRemoveWriterOperation } from './contracts/membership/handleApplyRemoveWriterOperation.js';
import { handleApplyAdminRecoveryOperation } from './contracts/admin/handleApplyAdminRecoveryOperation.js';
import { handleApplyAddIndexerOperation } from './contracts/membership/handleApplyAddIndexerOperation.js';
import { handleApplyRemoveIndexerOperation } from './contracts/membership/handleApplyRemoveIndexerOperation.js';
import { handleApplyBanValidatorOperation } from './contracts/membership/handleApplyBanValidatorOperation.js';
import { handleApplyBootstrapDeploymentOperation } from './contracts/deployments/handleApplyBootstrapDeploymentOperation.js';
import { handleApplyTxOperation } from './contracts/transactions/handleApplyTxOperation.js';
import { handleApplyTransferOperation } from './contracts/transactions/handleApplyTransferOperation.js';
import { handleApplySetEpochOperation } from './contracts/consensus/handleApplySetEpochOperation.js';
import { handleApplySetGenesisEpoch } from './contracts/consensus/handleApplySetGenesisEpoch.js';
import { handleApplySetConsensusConfig } from './contracts/consensus/handleApplySetConsensusConfig.js';
import { handleApplyHtlcLockOperation } from './contracts/htlc/handleApplyHtlcLockOperation.js';
import { handleApplyHtlcClaimOperation } from './contracts/htlc/handleApplyHtlcClaimOperation.js';
import { handleApplyHtlcRefundOperation } from './contracts/htlc/handleApplyHtlcRefundOperation.js';

/**
 * Only the composed State exposes both sets of methods.
 * @typedef {ReturnType<typeof stateApi>['prototype']} StateApiMethods
 * @typedef {ReturnType<typeof applyDispatcher>['prototype']} StateApplyMethods
 */

// TODO: _transfer and _transferFeeTxOperation need to receive actor node entries as buffers.
/** @type {new (...args: any[]) => StateApiMethods & StateApplyMethods} */
const StateBase = [
    stateApi,
    sharedApply,
    handleApplyInitializeBalanceOperation,
    handleApplyDisableBalanceInitializationOperation,
    handleApplyAddAdminOperation,
    handleApplyAppendWhitelistOperation,
    handleApplyAddWriterOperation,
    handleApplyRemoveWriterOperation,
    handleApplyAdminRecoveryOperation,
    handleApplyAddIndexerOperation,
    handleApplyRemoveIndexerOperation,
    handleApplyBanValidatorOperation,
    handleApplyBootstrapDeploymentOperation,
    handleApplyTxOperation,
    handleApplyTransferOperation,
    handleApplySetEpochOperation,
    handleApplySetGenesisEpoch,
    handleApplySetConsensusConfig,
    handleApplyHtlcLockOperation,
    handleApplyHtlcClaimOperation,
    handleApplyHtlcRefundOperation,
    applyDispatcher,
].reduce((baseState, contract) => contract(baseState), ReadyResource);

class State extends StateBase {
    _writeQueue = new PQueue({ concurrency: 1 });
    _base;
    _hardforkManager;
    _bee;
    _store;
    _writingKey;
    _config
    _wallet
    _stateValidationSchema;
    // Apply can run during replay before the network (or the local solver) starts.
    _vdfVerifier = new VDFVerifier();
    #proposalVerifier = new VDFVerifier();
    _activeWriterCountCache = new Map();
    _stateEventQueue = new StateEventQueue();
    _viewUpdateListener = () => {
        this.handleViewUpdate().catch(error => {
            if (!this.closing) console.error('Failed to read signed state events', error);
        });
    };
    _fastForwardListener = () => {
        this._stateEventQueue.fastForward(this.getSignedLength());
        this._viewUpdateListener();
        this._localIndexerUpdate();
    };
    _localIndexerUpdate = () => this._emitEvent(CustomEventType.LOCAL_INDEXER_UPDATE);
    _confirmationWatch = null;

    /**
     * @param {Corestore} store
     * @param {IWallet} wallet
     * @param {Config} config
     **/
    constructor(store, wallet, config) {
        super();

        this._config = config
        this._wallet = wallet
        this._store = store;

        this._stateValidationSchema = new StateValidationSchema(config);
        this._hardforkManager = new HardforkManager(config, releases);
        this._base = new Autobase(this._store, this._config.bootstrap, {
            ackInterval: ACK_INTERVAL,
            valueEncoding: AUTOBASE_VALUE_ENCODING,
            bigBatches: false,
            optimistic: false,
            fastForward: !this._hardforkManager.enabled,
            open: this._setupHyperbee.bind(this),
            apply: this.applyHandler,
        })
        if (this._hardforkManager.enabled) this._base.pause();
    }

    get base() {
        return this._base;
    }

    get writingKey() {
        return this._writingKey;
    }

    get stateValidationSchema() {
        return this._stateValidationSchema;
    }

    get applyHandler() {
        return this._hardforkManager.wrapApply(this._apply.bind(this));
    }

    verifyProposalVdf(challenge, difficulty, proof, bits) {
        return this.#proposalVerifier.verify(challenge, difficulty, proof, bits);
    }

    closeVdfVerifiers() {
        return Promise.all([this._vdfVerifier.close(), this.#proposalVerifier.close()]);
    }

    async _open() {
        console.log("State initialization...")
        await this._base.ready();
        try {
            await this._hardforkManager.initialize(this._base);
        } catch (error) {
            await this._base.close();
            throw error;
        }
        this._writingKey = this._base.local.key;

        // Catch-up events describe state which is already available at startup.
        this._stateEventQueue.clear(this.getSignedLength());
        this._base.on('update', this._viewUpdateListener);
        await this._listeners()
        this._confirmationWatch = new ConfirmationWatch(this._base, {
            timeout: this._config.confirmationStallTimeout,
            writeQueue: this._hardforkManager.enabled ? this._writeQueue : null
        });
        this._confirmationWatch.start();
    }

    async _close() {
        console.log("State: closing gracefully...");
        this._confirmationWatch?.stop();
        await this.closeVdfVerifiers();

        this._base.off('update', this._viewUpdateListener);
        this._base.off(EventType.FAST_FORWARD, this._fastForwardListener);
        this._stateEventQueue.clear();
        this.removeAllListeners();

        if (this._bee !== null) {
            await this._bee.close();
        }
        await sleep(100);

        [EventType.IS_INDEXER,
            EventType.IS_NON_INDEXER,
            EventType.WRITABLE,
            EventType.UNWRITABLE
        ].forEach(event => {
            this._base.removeAllListeners(event)
        })

        if (this._base !== null) {
            await this._base.close();
        }
        await sleep(100);
    }


    async _listeners() {
        this._base.on(EventType.IS_INDEXER, () => {
            console.log("Current node is an indexer");
            this._localIndexerUpdate();
        });

        this._base.on(EventType.IS_NON_INDEXER, () => {
            console.log("Current node is not an indexer anymore");
            this._localIndexerUpdate();
        });

        // A fast-forward can skip both membership and genesis operations in apply.
        this._base.on(EventType.FAST_FORWARD, this._fastForwardListener);

        this._base.on(EventType.WRITABLE, async () => {
            console.log("Current node is writable");
        });

        this._base.on(EventType.UNWRITABLE, async () => {
            console.log("Current node is unwritable");
        });
    }

    _emitEvent(event, ...args) {
        try {
            this.emit(event, ...args)
        } catch (_ignored) { }
    }

    _setupHyperbee(store) {
        this._bee = new Hyperbee(store.get(TRAC_NAMESPACE), {
            extension: false,
            keyEncoding: HYPERBEE_KEY_ENCODING,
            valueEncoding: HYPERBEE_VALUE_ENCODING,
        })
        return this._bee;
    }
}

export default State;
