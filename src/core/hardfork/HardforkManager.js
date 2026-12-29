import b4a from 'b4a';
import { HardforkRegistry } from './HardforkRegistry.js';
import { ForkExecutor } from './ForkExecutor.js';
import { verifyForkCheckpoint, verifyLocalCheckpoint } from './CheckpointVerifier.js';
import { advanceToCheckpoint, replicateCheckpoint } from './openCheckpoint.js';

/**
 * Opens an MSB store at the checkpoint required by this release.
 * Networks without a registered bootstrap keep the ordinary apply handler.
 */
export class HardforkManager {
    #config;
    #registry;
    #verified = false;

    /**
     * @param {import('../../config/config.js').Config} config
     * @param {import('./HardforkRegistry.js').HardforkRelease[]} releases
     */
    constructor(config, releases) {
        this.#config = config;

        const bootstrap = b4a.toString(config.bootstrap, 'hex');
        const matches = releases.filter(release => release.bootstrap === bootstrap);
        if (!matches.length) return;

        if (matches.length !== 1 || matches[0].networkId !== config.networkId) {
            throw new Error('Ambiguous hardfork release or wrong network.');
        }

        this.#registry = new HardforkRegistry(matches[0]);
    }

    get enabled() {
        return !!this.#registry;
    }

    /**
     * Verify the local history before downloading a newer checkpoint.
     * Migration hooks must finish before Autobase resumes applying entries.
     */
    async initialize(base, connect = () => replicateCheckpoint(base.store, this.#config)) {
        if (!this.enabled) return;
        this.#verified = false;

        const { checkpoint } = this.#registry.active;
        if (!base.paused || b4a.toString(base.key, 'hex') !== checkpoint.bootstrap) {
            throw new Error('Hardfork initialization requires the paused release bootstrap.');
        }

        const local = this.#registry.atSignedLength(base.core.signedLength)?.checkpoint;
        const pending = !local && base.core.length > 0 ? this.#registry.forks[0].checkpoint : null;
        if (pending && !matchesForkKeys(base, pending)) {
            throw new Error('Unrecognized pre-fork store. Run the transitional release first.');
        }

        try {
            await this.#openCheckpoint(base, local, pending, connect);
            base.fastForwardEnabled = true;
        } catch (error) {
            this.#verified = false;
            base.pause();
            throw error;
        }
    }

    async #openCheckpoint(base, local, pending, connect) {
        const { checkpoint } = this.#registry.active;
        const timeout = this.#config.bootstrapTimeout;
        const onVerified = async () => {
            await this.#migrateLocal(base.local);
            this.#verified = true;
        };

        let disconnect;
        try {
            if (local && !(await verifyLocalCheckpoint(base.core, base.view.core, local))) {
                disconnect = await connect();
                await verifyForkCheckpoint(base.core, base.view.core, local, { timeout });
            }

            if (local === checkpoint) {
                await onVerified();
                base.resume();
                return;
            }

            disconnect ??= await connect();
            await advanceToCheckpoint(base, checkpoint, timeout, onVerified, pending);
        } finally {
            await disconnect?.();
        }
    }

    /**
     * Selects the handler once at startup. Both ordinary operations and the
     * optional transition must run on top of the verified checkpoint.
     */
    wrapApply(apply) {
        if (!this.enabled) return apply;

        const { transition } = this.#registry;
        let dispatch = apply;
        if (transition) {
            const executor = new ForkExecutor(transition.fork);
            dispatch = executor.wrapApply(apply, this.#config, transition.plan);
        }

        return (nodes, view, host) => {
            this.assertApplicable(view, host);
            return dispatch(nodes, view, host);
        };
    }

    assertApplicable(view, host) {
        if (!this.enabled) return;

        const { id, checkpoint } = this.#registry.active;
        if (
            this.#verified &&
            view.core.length >= checkpoint.view.length &&
            host.system.core.length >= checkpoint.system.length
        ) {
            return;
        }

        throw new Error(`Cannot apply history before the HF${id} checkpoint.`);
    }

    /**
     * Runs hooks in fork order. Each hook can retry after interruption.
     * Only the local writer stores the completion markers.
     */
    async #migrateLocal(local) {
        for (const fork of this.#registry.forks) {
            if (!fork.migrate) continue;

            const markerKey = `msb/hardfork/${fork.id}`;
            const checkpointHash = b4a.from(fork.checkpoint.system.hash, 'hex');
            const completedHash = await local.getUserData(markerKey);
            if (completedHash) {
                if (!b4a.equals(completedHash, checkpointHash)) {
                    throw new Error('Conflicting local migration checkpoint.');
                }
                continue;
            }

            await fork.migrate({
                checkpoint: fork.checkpoint,
                get: name => local.getUserData(`msb/local/${name}`),
                set: (name, value) => local.setUserData(`msb/local/${name}`, value)
            });
            await local.setUserData(markerKey, checkpointHash);
        }
    }
}

// Rotated keys allow a shorter store to request the missing ACKs. The signed
// checkpoint and the local view still have to match before apply can resume.
function matchesForkKeys(base, checkpoint) {
    if (!base.core.key || !base.view?.core?.key) return false;
    return b4a.toString(base.core.key, 'hex') === checkpoint.system.key &&
        b4a.toString(base.view.core.key, 'hex') === checkpoint.view.key;
}
