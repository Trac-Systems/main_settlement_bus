/**
 * @typedef {object} LocalMigration
 * @property {import('./CheckpointVerifier.js').ForkCheckpoint} checkpoint
 * @property {(name: string) => Promise<Buffer|null>} get
 * @property {(name: string, value: Buffer) => Promise<void>} set
 *
 * @typedef {object} Hardfork
 * @property {number} id
 * @property {number|null} previousFork
 * @property {string} name
 * @property {import('./CheckpointVerifier.js').ForkCheckpoint|null} [checkpoint]
 * @property {(view: import('hyperbee')) => Promise<void>} [checkView]
 * @property {(context: LocalMigration) => Promise<void>} [migrate]
 *
 * @typedef {{fork: Hardfork, plan: import('./ForkExecutor.js').ForkPlan}} ForkTransition
 * @typedef {object} SyncPoint
 * @property {import('./CheckpointVerifier.js').ForkCheckpoint} checkpoint Later signed state of the active fork.
 * @property {import('./ForkExecutor.js').ForkPlan[]} sources Trusted pre-HF001 plans, one per legacy core pair.
 *
 * @typedef {object} HardforkRelease
 * @property {string} bootstrap
 * @property {number} networkId
 * @property {Hardfork[]} forks Confirmed forks in activation order.
 * @property {SyncPoint|null} [sync] Optional public startup point after maintenance.
 * @property {ForkTransition|null} [transition] Optional next fork for a transitional build.
 */

/**
 * Validates and snapshots the fork history for a single bootstrap.
 * The last confirmed checkpoint sets the minimum state for this release.
 */
export class HardforkRegistry {
    /** @param {HardforkRelease} release */
    constructor(release) {
        if (
            !isHash(release?.bootstrap) ||
            !Number.isSafeInteger(release.networkId) ||
            !Array.isArray(release.forks) ||
            release.forks.length === 0
        ) {
            throw new Error('Invalid hardfork release.');
        }

        const forks = [];
        for (const fork of release.forks) {
            const previousFork = forks.at(-1);
            forks.push(prepareConfirmedFork(fork, previousFork, release));
        }

        this.forks = Object.freeze(forks);
        this.active = forks.at(-1);
        this.sync = release.sync == null ? null : prepareSyncPoint(release, forks);
        this.startupCheckpoint = this.sync?.checkpoint ?? this.active.checkpoint;
        this.transition = release.transition ? prepareTransition(release, this.active, this.startupCheckpoint) : null;
        Object.freeze(this);
    }

    /**
     * Finds the latest checkpoint covered by the signed system length.
     * A failed verification of that checkpoint must stop startup.
     *
     * @param {number} length
     * @returns {Hardfork|null} The matching fork, or null before the first checkpoint.
     */
    atSignedLength(length) {
        let start = 0;
        let end = this.forks.length;

        while (start < end) {
            const middle = Math.floor((start + end) / 2);
            const checkpoint = this.forks[middle].checkpoint;
            if (checkpoint.system.length <= length) {
                start = middle + 1;
            } else {
                end = middle;
            }
        }

        return this.forks[start - 1] ?? null;
    }
}

function prepareSyncPoint(release, forks) {
    const active = forks.at(-1);
    const original = active.checkpoint;
    const checkpoint = snapshotRecord(release.sync.checkpoint, active, release);
    if (
        checkpoint.admin.key !== original.admin.key ||
        checkpoint.admin.length !== original.admin.length ||
        checkpoint.system.length <= original.system.length ||
        !preservesView(original.view, checkpoint.view) ||
        !Array.isArray(release.sync.sources)
    ) {
        throw new Error('Invalid hardfork synchronization point.');
    }

    // A legacy store must match a pair of keys from the authenticated release.
    // The last pre-fork system entry is rewritten, so keep its original hash.
    const first = forks[0];
    const pairs = new Set();
    const sources = release.sync.sources.map(record => {
        const source = snapshotRecord(record, first, release);
        const pair = source.system.key + '/' + source.view.key;
        if (
            pairs.has(pair) ||
            source.system.key === first.checkpoint.system.key ||
            source.view.key === first.checkpoint.view.key ||
            source.system.length >= first.checkpoint.system.length ||
            !preservesView(source.view, first.checkpoint.view)
        ) {
            throw new Error('Invalid pre-fork synchronization source.');
        }
        pairs.add(pair);
        return source;
    });
    return Object.freeze({ checkpoint, sources: Object.freeze(sources) });
}

function prepareConfirmedFork(fork, previousFork, release) {
    validateFork(fork, previousFork);
    if (!fork.checkpoint) {
        throw new Error(`Missing signed hardfork checkpoint for HF${fork.id}.`);
    }

    const checkpoint = snapshotRecord(fork.checkpoint, fork, release);
    if (previousFork && !isValidSuccessor(previousFork.checkpoint, checkpoint)) {
        throw new Error('Inconsistent hardfork checkpoint history.');
    }

    return Object.freeze({ ...fork, checkpoint });
}

function prepareTransition(release, active, startupCheckpoint) {
    const { fork, plan } = release.transition;
    validateFork(fork, active);

    // A plan describes the source cores and the admin position before the fork.
    const snapshot = snapshotRecord(plan, fork, release);
    if (
        fork.checkpoint ||
        typeof snapshot.admin.address !== 'string' ||
        !snapshot.admin.address ||
        snapshot.system.length <= startupCheckpoint.system.length ||
        !preservesView(startupCheckpoint.view, snapshot.view)
    ) {
        throw new Error('Invalid transitional fork plan.');
    }

    return Object.freeze({
        fork: Object.freeze({ ...fork }),
        plan: snapshot
    });
}

function validateFork(fork, previousFork) {
    if (
        !isPositiveInteger(fork?.id) ||
        fork.id <= (previousFork?.id ?? 0) ||
        fork.previousFork !== (previousFork?.id ?? null) ||
        typeof fork.name !== 'string' ||
        !fork.name.trim() ||
        (fork.checkView !== undefined && typeof fork.checkView !== 'function') ||
        (fork.migrate !== undefined && typeof fork.migrate !== 'function')
    ) {
        throw new Error('Invalid hardfork definition or predecessor.');
    }
}

// Plans and checkpoints share the same network, core and membership fields.
function snapshotRecord(record, fork, release) {
    if (
        !record ||
        record.forkId !== fork.id ||
        record.previousFork !== fork.previousFork ||
        record.bootstrap !== release.bootstrap ||
        record.networkId !== release.networkId ||
        !isValidAnchor(record.system) ||
        !isValidAnchor(record.view) ||
        !isValidMembership(record.admin, record.indexers)
    ) {
        throw new Error(`Invalid hardfork pin for HF${fork.id}.`);
    }

    return Object.freeze({
        ...record,
        system: Object.freeze({ ...record.system }),
        view: Object.freeze({ ...record.view }),
        indexers: Object.freeze([...record.indexers]),
        admin: Object.freeze({ ...record.admin })
    });
}

function isValidMembership(admin, indexers) {
    return isHash(admin?.key) &&
        isPositiveInteger(admin.length) &&
        Array.isArray(indexers) &&
        indexers.every(isHash) &&
        indexers.includes(admin.key) &&
        new Set(indexers).size === indexers.length;
}

// A confirmed fork rotates both core keys, even when the MSB view is unchanged.
function isValidSuccessor(previous, next) {
    return next.system.length > previous.system.length &&
        next.system.key !== previous.system.key &&
        next.view.key !== previous.view.key &&
        preservesView(previous.view, next.view);
}

function preservesView(previous, next) {
    return next.length > previous.length || (next.length === previous.length && next.hash === previous.hash);
}

function isValidAnchor(anchor) {
    return isHash(anchor?.key) && isHash(anchor.hash) && isPositiveInteger(anchor.length);
}

function isHash(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isPositiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}
