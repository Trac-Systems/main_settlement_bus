import b4a from 'b4a';
import FastForward from 'autobase/lib/fast-forward.js';
import Hyperswarm from 'hyperswarm';
import { swarmOptions } from '../network/shared/swarmOptions.js';
import { verifyForkCheckpoint, verifyViewContinuity } from './CheckpointVerifier.js';

/**
 * Replicates Corestore data while State is opening. The ordinary MSB network
 * starts after the checkpoint has been verified.
 *
 * @returns {() => Promise<void>} Stops the temporary replication swarm.
 */
export function replicateCheckpoint(store, config) {
    const swarm = new Hyperswarm(swarmOptions(config));
    swarm.on('connection', socket => store.replicate(socket));
    swarm.join(config.channel, { client: true, server: false });

    return () => swarm.destroy();
}

/**
 * Uses the Autobase 7.20.1 fast-forward API to verify the target while apply
 * is paused. After migration, verify the cores Autobase actually installed.
 *
 * @param {import('autobase')} base
 * @param {import('./CheckpointVerifier.js').ForkCheckpoint} checkpoint
 * @param {number} timeout Bootstrap timeout in milliseconds for each missing block.
 * @param {() => Promise<void>} onVerified Runs local migrations before resuming.
 * @param {import('./CheckpointVerifier.js').ForkCheckpoint|null} pending Earlier checkpoint awaiting ACKs.
 */
export async function advanceToCheckpoint(base, checkpoint, timeout, onVerified, pending) {
    const readOptions = { timeout };
    const systemKey = b4a.from(checkpoint.system.key, 'hex');
    const system = base.store.get({ key: systemKey, active: true });
    const view = base.store.get({ key: b4a.from(checkpoint.view.key, 'hex') });
    try {
        await Promise.all([system.ready(), view.ready()]);
        // FastForward takes the current length immediately for a nonempty core.
        // Wait for the pinned block on the replicated core, outside the paused batch.
        if (system.signedLength < checkpoint.system.length) {
            await system.get(checkpoint.system.length - 1, readOptions);
        }

        const fastForward = new FastForward(base, systemKey, { verified: false, force: true, timeout });
        await base._runFastForward(fastForward);

        validateFastForwardTarget(base, checkpoint, systemKey);
        // A reader can miss the final ACKs of HF001 and return after a later fork.
        if (pending && pending !== checkpoint) await verifyForkCheckpoint(system, view, pending, readOptions);
        await verifyForkCheckpoint(system, view, checkpoint, readOptions);
        if (base.core.length) await verifyViewContinuity(base.view.core, view, readOptions);
    } finally {
        await Promise.all([view.close(), system.close()]);
    }

    await onVerified();
    base.resume();
    await base.update();
    await verifyForkCheckpoint(base.core, base.view.core, checkpoint, readOptions);
}

function validateFastForwardTarget(base, checkpoint, systemKey) {
    const target = base.fastForwardTo;
    // The target also contains Autobase's internal encryption view.
    const msbView = target?.views.find(entry => b4a.toString(entry.key, 'hex') === checkpoint.view.key);
    if (
        !msbView ||
        msbView.length < checkpoint.view.length ||
        msbView.length < base.view.core.length ||
        !b4a.equals(target.key, systemKey) ||
        target.length < checkpoint.system.length ||
        target.length < base.core.length
    ) {
        throw new Error('Unable to fetch hardfork checkpoint.');
    }
}
