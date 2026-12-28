import b4a from 'b4a';
import FastForward from 'autobase/lib/fast-forward.js';
import Hyperswarm from 'hyperswarm';
import { verifyForkCheckpoint, verifyViewContinuity } from './CheckpointVerifier.js';

/**
 * Replicates Corestore data while State is opening. The ordinary MSB network
 * starts after the checkpoint has been verified.
 *
 * @returns {() => Promise<void>} Stops the temporary replication swarm.
 */
export function replicateCheckpoint(store, config) {
    const swarm = new Hyperswarm({ bootstrap: config.dhtBootstrap });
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
 * @param {Function} connect Starts replication and returns a disconnect function.
 * @param {number} timeout Bootstrap timeout in milliseconds.
 * @param {() => Promise<void>} onVerified Runs local migrations before resuming.
 */
export async function advanceToCheckpoint(base, checkpoint, connect, timeout, onVerified) {
    const disconnect = await connect();
    try {
        const systemKey = b4a.from(checkpoint.system.key, 'hex');
        const fastForward = new FastForward(base, systemKey, { verified: false, force: true, timeout });
        await base._runFastForward(fastForward);

        validateFastForwardTarget(base, checkpoint, systemKey);
        await verifyTargetCores(base, checkpoint, systemKey);
        await onVerified();

        base.resume();
        await base.update();
        await verifyForkCheckpoint(base.core, base.view.core, checkpoint);
    } finally {
        await disconnect();
    }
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

async function verifyTargetCores(base, checkpoint, systemKey) {
    const system = base.store.get({ key: systemKey });
    const view = base.store.get({ key: b4a.from(checkpoint.view.key, 'hex') });

    try {
        await Promise.all([system.ready(), view.ready()]);
        await verifyForkCheckpoint(system, view, checkpoint);
        if (base.core.length) {
            await verifyViewContinuity(base.view.core, view);
        }
    } finally {
        await Promise.all([view.close(), system.close()]);
    }
}
