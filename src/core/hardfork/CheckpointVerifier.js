import b4a from 'b4a';
import SystemView from 'autobase/lib/system.js';

const READ_TIMEOUT_MS = 10_000;
const toHex = key => b4a.toString(key, 'hex');

class MissingCheckpointBlock extends Error {}

/**
 * @typedef {object} ForkCheckpoint
 * @property {number} forkId
 * @property {number|null} previousFork
 * @property {number} networkId
 * @property {string} bootstrap
 * @property {{key: string, length: number, hash: string}} system Signed post-fork system prefix.
 * @property {{key: string, length: number, hash: string}} view MSB view at that system length.
 * @property {string[]} indexers Writing keys in Autobase order.
 * @property {{key: string, length: number}} admin Confirmed position of the fork operation.
 */

/**
 * Each transitional indexer builds the checkpoint at the same signed length.
 * Compare the results before including the checkpoint in a release.
 *
 * @param {import('autobase')} base
 * @param {import('./ForkExecutor.js').ForkPlan} plan
 * @param {number} length Agreed post-fork system length.
 * @returns {Promise<ForkCheckpoint>}
 */
export async function createForkCheckpoint(base, plan, length) {
    const system = base.core;
    const view = base.view.core;
    validateForkResult(base, plan, length);

    const snapshot = await readSignedCheckpoint(system, view, length, plan.admin);
    if (
        !sameIndexers(snapshot.indexers, plan.indexers) ||
        snapshot.view.key !== toHex(view.key) ||
        snapshot.view.length !== plan.view.length ||
        snapshot.view.hash !== plan.view.hash
    ) {
        throw new Error('Fork changed membership or MSB state.');
    }

    return {
        forkId: plan.forkId,
        previousFork: plan.previousFork,
        networkId: plan.networkId,
        bootstrap: plan.bootstrap,
        system: { key: toHex(system.key), length, hash: snapshot.systemHash },
        view: snapshot.view,
        indexers: snapshot.indexers,
        admin: { key: plan.admin.key, length: plan.admin.length }
    };
}

/**
 * Capture the same signed position on every restored indexer. Keep the fork
 * operation and its original checkpoint as independent verification inputs.
 *
 * @param {import('autobase')} base
 * @param {ForkCheckpoint} checkpoint
 * @param {number} length Agreed signed system length after maintenance.
 * @returns {Promise<ForkCheckpoint>}
 */
export async function createSyncCheckpoint(base, checkpoint, length) {
    const system = base.core;
    const view = base.view.core;
    if (
        toHex(base.key) !== checkpoint.bootstrap ||
        length <= checkpoint.system.length ||
        length <= (system.manifest.prologue?.length ?? 0)
    ) {
        throw new Error('Expected a signed system update after the hardfork.');
    }

    await verifyForkCheckpoint(system, view, checkpoint);
    const snapshot = await readSignedCheckpoint(system, view, length, checkpoint.admin);
    if (
        snapshot.view.key !== toHex(view.key) ||
        snapshot.view.length < checkpoint.view.length ||
        !sameIndexers(snapshot.indexers, base.system.indexers.map(indexer => toHex(indexer.key))) ||
        base.system.pendingIndexers.length ||
        system.manifest.signers.length !== snapshot.indexers.length ||
        view.manifest.signers.length !== snapshot.indexers.length
    ) {
        throw new Error('Unsettled synchronization checkpoint.');
    }

    return {
        ...checkpoint,
        system: { key: toHex(system.key), length, hash: snapshot.systemHash },
        view: snapshot.view,
        indexers: snapshot.indexers
    };
}

// Autobase rewrites the last system block with new view keys and entropy.
// The MSB view keeps the exact length and hash agreed before the fork.
function validateForkResult(base, plan, length) {
    const system = base.core;
    const view = base.view.core;
    const systemPrologue = system.manifest.prologue;
    const viewPrologue = view.manifest.prologue;

    if (
        toHex(base.key) !== plan.bootstrap ||
        toHex(system.key) === plan.system.key ||
        toHex(view.key) === plan.view.key ||
        view.length !== plan.view.length ||
        systemPrologue?.length !== plan.system.length ||
        length <= systemPrologue.length ||
        viewPrologue?.length !== plan.view.length ||
        toHex(viewPrologue.hash) !== plan.view.hash ||
        toHex(systemPrologue.hash) === plan.system.hash
    ) {
        throw new Error('Expected the signed result of the agreed fork.');
    }
}

/**
 * Checks the full local view, including writes signed since the last checkpoint.
 * Both cores must have the same tree hash at the local signed length.
 *
 * @param {import('hypercore')} local
 * @param {import('hypercore')} target
 * @param {{timeout?: number}} [options] Timeout for each missing block in milliseconds.
 */
export async function verifyViewContinuity(local, target, { timeout = READ_TIMEOUT_MS } = {}) {
    const length = local.signedLength;
    if (length !== local.length || !length || target.signedLength < length) {
        throw new Error('Cannot advance an unsigned or divergent MSB view.');
    }

    const localHash = await readSignedPrefixHash(local, length, { timeout });
    const targetHash = await readSignedPrefixHash(target, length, { timeout });
    if (localHash !== targetHash) {
        throw new Error('Cannot advance an unsigned or divergent MSB view.');
    }
}

/**
 * The fork rewrites the very last system entry, so use the recorded hash at
 * the boundary. Intermediate indexer sets can sign more ACKs after a plan
 * is recorded. In that case verify both the plan and the longer signed prefix.
 */
export async function verifyLegacySource(base, system, view, source, options) {
    const length = base.core.signedLength;
    if (!length || base.view.core.length > source.view.length) {
        throw new Error('Legacy store is outside the approved synchronization source.');
    }

    if (length > source.system.length) {
        const plannedHash = await readSignedPrefixHash(base.core, source.system.length, options);
        if (plannedHash !== source.system.hash) throw new Error('Divergent pre-fork history.');
    }

    const localHash = await readSignedPrefixHash(base.core, length, options);
    const expectedHash = length === source.system.length
        ? source.system.hash
        : await readSignedPrefixHash(system, length, options);
    const viewHash = await readSignedPrefixHash(view, source.view.length, options);
    if (localHash !== expectedHash || viewHash !== source.view.hash) {
        throw new Error('Divergent pre-fork history.');
    }
}

/**
 * Fast-forward clears Autobase's pending update list. Only migrate a writer
 * whose entire local feed is already included at the signed destination.
 */
export async function verifyWriterPosition(local, system, length, options) {
    if (!local.length) return;
    const snapshot = new SystemView(system.session(options), { checkout: length });
    try {
        await snapshot.ready();
        const member = await snapshot.get(local.key, options);
        if (!member || member.isRemoved || member.length !== local.length) {
            throw new Error('Cannot migrate an unconfirmed or inactive local writer.');
        }
    } finally {
        await snapshot.close();
    }
}

/**
 * Probe the complete checkpoint, including the Hyperbee path to the admin.
 * Only unavailable blocks can be recovered by connecting to peers.
 */
export async function verifyLocalCheckpoint(system, view, checkpoint) {
    try {
        await verifyForkCheckpoint(system, view, checkpoint, { wait: false });
        return true;
    } catch (error) {
        if (error instanceof MissingCheckpointBlock || error.code === 'BLOCK_NOT_AVAILABLE') return false;
        throw error;
    }
}

/**
 * A later indexer change can rotate both live keys. Verify the signed system
 * prefix and the historical view key at the agreed checkpoint length.
 *
 * @param {import('hypercore')} system
 * @param {import('hypercore')} view
 * @param {ForkCheckpoint} checkpoint
 * @param {{wait?: boolean, timeout?: number}} [options] Controls reads of missing blocks.
 */
export async function verifyForkCheckpoint(system, view, checkpoint, options) {
    const { length, key, hash } = checkpoint.system;
    if (toHex(system.key) !== key) {
        const coversCheckpoint = system.manifest.prologue?.length >= length;
        if (!coversCheckpoint) throw new Error('Wrong hardfork system key.');
        if (toHex(view.key) !== checkpoint.view.key && !(view.manifest.prologue?.length >= checkpoint.view.length)) {
            throw new Error('Wrong hardfork view key.');
        }
    } else if (toHex(view.key) !== checkpoint.view.key) {
        throw new Error('Hardfork checkpoint mismatch.');
    }

    const snapshot = await readSignedCheckpoint(system, view, length, checkpoint.admin, options);
    if (
        snapshot.systemHash !== hash ||
        !sameIndexers(snapshot.indexers, checkpoint.indexers) ||
        snapshot.view.key !== checkpoint.view.key ||
        snapshot.view.length !== checkpoint.view.length ||
        snapshot.view.hash !== checkpoint.view.hash
    ) {
        throw new Error('Hardfork checkpoint mismatch.');
    }
}

async function readSignedCheckpoint(system, view, length, admin, { wait, timeout = READ_TIMEOUT_MS } = {}) {
    const options = { wait, timeout };
    const systemHash = await readSignedPrefixHash(system, length, options);
    const snapshot = new SystemView(system.session(options), { checkout: length });

    try {
        await snapshot.ready();
        if (snapshot.views.length !== 1 || snapshot.pendingIndexers.length || !snapshot.indexers.length) {
            throw new Error('Invalid hardfork system checkpoint.');
        }

        const adminKey = b4a.from(admin.key, 'hex');
        const member = await snapshot.get(adminKey, { timeout });
        if (!member || member.length < admin.length) {
            throw new Error('Fork operation has not been confirmed.');
        }

        const [viewEntry] = snapshot.views;
        return {
            systemHash,
            indexers: snapshot.indexers.map(indexer => toHex(indexer.key)),
            view: {
                key: toHex(viewEntry.key),
                length: viewEntry.length,
                hash: await readSignedPrefixHash(view, viewEntry.length, options)
            }
        };
    } finally {
        await snapshot.close();
    }
}

async function readSignedPrefixHash(core, length, options) {
    if (!Number.isSafeInteger(length) || length < 1 || core.signedLength < length) {
        throw new Error('Missing signed hardfork prefix.');
    }

    const block = await core.get(length - 1, options);
    if (block === null) throw new MissingCheckpointBlock('Missing hardfork checkpoint block.');
    return toHex(await core.treeHash(length));
}

function sameIndexers(actual, expected) {
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
