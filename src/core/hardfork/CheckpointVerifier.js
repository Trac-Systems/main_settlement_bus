import b4a from 'b4a';
import SystemView from 'autobase/lib/system.js';

const READ_TIMEOUT_MS = 10_000;
const toHex = key => b4a.toString(key, 'hex');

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
 */
export async function verifyViewContinuity(local, target) {
    const length = local.signedLength;
    if (length !== local.length || !length || target.signedLength < length) {
        throw new Error('Cannot advance an unsigned or divergent MSB view.');
    }

    const localHash = await readSignedPrefixHash(local, length);
    const targetHash = await readSignedPrefixHash(target, length);
    if (localHash !== targetHash) {
        throw new Error('Cannot advance an unsigned or divergent MSB view.');
    }
}

/**
 * A later indexer change can rotate both live keys. Verify the signed system
 * prefix and the historical view key at the agreed checkpoint length.
 *
 * @param {import('hypercore')} system
 * @param {import('hypercore')} view
 * @param {ForkCheckpoint} checkpoint
 */
export async function verifyForkCheckpoint(system, view, checkpoint) {
    const { length, key, hash } = checkpoint.system;
    if (toHex(system.key) !== key) {
        const coversCheckpoint = system.manifest.prologue?.length >= length;
        if (!coversCheckpoint) throw new Error('Wrong hardfork system key.');
    }

    const snapshot = await readSignedCheckpoint(system, view, length, checkpoint.admin);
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

async function readSignedCheckpoint(system, view, length, admin) {
    const systemHash = await readSignedPrefixHash(system, length);
    const snapshot = new SystemView(system.session(), { checkout: length });

    try {
        await snapshot.ready();
        if (snapshot.views.length !== 1 || snapshot.pendingIndexers.length || !snapshot.indexers.length) {
            throw new Error('Invalid hardfork system checkpoint.');
        }

        const adminKey = b4a.from(admin.key, 'hex');
        const member = await snapshot.get(adminKey, { timeout: READ_TIMEOUT_MS });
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
                hash: await readSignedPrefixHash(view, viewEntry.length)
            }
        };
    } finally {
        await snapshot.close();
    }
}

async function readSignedPrefixHash(core, length) {
    if (!Number.isSafeInteger(length) || length < 1 || core.signedLength < length) {
        throw new Error('Missing signed hardfork prefix.');
    }

    await core.get(length - 1, { timeout: READ_TIMEOUT_MS });
    return toHex(await core.treeHash(length));
}

function sameIndexers(actual, expected) {
    return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
