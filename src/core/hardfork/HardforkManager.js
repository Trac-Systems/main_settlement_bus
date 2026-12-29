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
        const source = pending && this.#registry.sync?.sources.find(plan => matchesForkKeys(base, plan));
        if (pending && !source && !matchesForkKeys(base, pending)) {
            throw new Error('Unrecognized pre-fork store. Check the approved legacy sources for this release.');
        }

        try {
            await this.#openCheckpoint(base, local, pending, source, connect);
            base.fastForwardEnabled = true;
        } catch (error) {
            this.#verified = false;
            base.pause();
            throw error;
        }
    }

    async #openCheckpoint(base, local, pending, source, connect) {
        const { checkpoint } = this.#registry.active;
        const target = this.#registry.startupCheckpoint;
        const timeout = this.#config.bootstrapTimeout;
        const onVerified = async () => {
            await this.#migrateLocal(base.local);
            this.#verified = true;
        };

        let disconnect;
        try {
            const current = base.core.signedLength >= target.system.length;
            const localChecks = local ? [local] : [];
            if (current && target !== local) localChecks.push(target);
            for (const pin of localChecks) {
                if (await verifyLocalCheckpoint(base.core, base.view.core, pin)) continue;
                disconnect ??= await connect();
                await verifyForkCheckpoint(base.core, base.view.core, pin, { timeout });
            }

            if (current) {
                await onVerified();
                base.resume();
                return;
            }

            disconnect ??= await connect();
            // A later synchronization point must also prove the actual fork.
            const required = [];
            if (pending && pending !== checkpoint) required.push(pending);
            if (checkpoint !== target) required.push(checkpoint);
            await advanceToCheckpoint(base, target, timeout, onVerified, required, source);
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

        const { id } = this.#registry.active;
        const checkpoint = this.#registry.startupCheckpoint;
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
