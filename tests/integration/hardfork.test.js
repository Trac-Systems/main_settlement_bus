import test from 'brittle';
import Autobase from 'autobase';
import Corestore from 'corestore';
import b4a from 'b4a';
import { createWallet, defaultOpenHyperbeeView, deriveIndexerSequenceState, sync } from '../helpers/autobaseTestHelpers.js';
import { config, overrideConfig } from '../helpers/config.js';
import { createForkPlan, legacyForkHandler, signForkPlan } from '../../scripts/hardfork/legacy.js';
import {
    createForkCheckpoint,
    createSyncCheckpoint,
    verifyForkCheckpoint
} from '../../src/core/hardfork/CheckpointVerifier.js';
import { HardforkManager } from '../../src/core/hardfork/HardforkManager.js';
import { ForkExecutor } from '../../src/core/hardfork/ForkExecutor.js';
import adminEntry from '../../src/core/state/utils/adminEntry.js';
import { EntryType } from '../../src/utils/constants.js';

function connect(source, target) {
    const left = source.replicate(true);
    const right = target.replicate(false);
    left.pipe(right).pipe(left);

    return () => {
        left.destroy();
        right.destroy();
    };
}

async function openBase(path, bootstrap, apply, paused = false) {
    const store = new Corestore(path);
    const base = new Autobase(store, bootstrap, {
        open: defaultOpenHyperbeeView,
        valueEncoding: 'binary',
        ackInterval: 0,
        ackThreshold: 0,
        optimistic: false,
        bigBatches: false,
        fastForward: false,
        apply
    });

    if (paused) base.pause();
    await base.ready();
    return base;
}

async function confirm(nodes, rounds) {
    for (let round = 0; round < rounds; round++) {
        for (const node of nodes) {
            if (!node.writable) continue;
            await node.append(null);
            await sync(nodes);
        }
    }
}

async function setupForkNetwork(t, { bootstrapTimeout = 5_000 } = {}) {
    const wallet = await createWallet();
    const nodes = [];
    const streams = [];
    let apply = legacyApply;
    let replayed = 0;

    // The test log uses a writing key to promote an indexer and a prefixed key
    // to remove one. All other entries advance the application view.
    async function legacyApply(batch, view, host) {
        for (const { value } of batch) {
            if (value.length === 32) {
                await host.addWriter(value, { isIndexer: true });
            } else if (value.length === 33) {
                await host.removeWriter(value.subarray(1));
            } else {
                const admin = adminEntry.encode(b4a.from(wallet.address), host.key, config.addressPrefix);
                await view.put(EntryType.ADMIN, admin);
            }
        }
    }

    t.teardown(async () => {
        for (const close of streams) close();
        await Promise.all(nodes.map(base => base.close()));
    });

    const dispatch = (...args) => apply(...args);
    const admin = await openBase(await t.tmp(), null, dispatch);
    nodes.push(admin);
    for (let index = 0; index < 2; index++) {
        const peer = await openBase(await t.tmp(), admin.key, dispatch);
        for (const other of nodes) streams.push(connect(other, peer));
        nodes.push(peer);
    }

    await admin.append(b4a.from('initialize'));
    await sync(nodes);
    for (const peer of nodes.slice(1)) {
        await admin.append(peer.local.key);
        await sync(nodes);
        await confirm(nodes, 3);
    }
    await admin.append(b4a.from('update'));
    await sync(nodes);
    await confirm(nodes, 3);

    function manager(...forks) {
        const readerConfig = overrideConfig({ bootstrap: admin.key, bootstrapTimeout });
        const release = { bootstrap: b4a.toString(admin.key, 'hex'), networkId: config.networkId, forks };
        return new HardforkManager(readerConfig, [release]);
    }

    async function withReader(path, run) {
        const reader = await openBase(path, admin.key, async () => { replayed++; }, true);
        const attach = () => {
            const connections = nodes.map(node => connect(node, reader));
            return () => connections.forEach(close => close());
        };

        try {
            await run(reader, attach);
        } finally {
            await reader.close();
        }
    }

    async function executeFork(handler, operation, plan) {
        apply = handler;
        await admin.append(operation);
        await sync(nodes);
        await confirm(nodes, 4);

        const signedLength = Math.min(...nodes.map(node => node.signedLength));
        const checkpoint = await createForkCheckpoint(admin, plan, signedLength);
        for (const peer of nodes) {
            t.alike(await createForkCheckpoint(peer, plan, signedLength), checkpoint);
        }
        return checkpoint;
    }

    async function runFork(definition) {
        const executor = new ForkExecutor(definition);
        const plan = await executor.createPlan(admin, config);
        for (const peer of nodes) {
            t.alike(await executor.createPlan(peer, config), plan);
        }

        const handler = executor.wrapApply(legacyApply, config, plan);
        const operation = await executor.signPlan(admin, config, plan, wallet);
        const checkpoint = await executeFork(handler, operation, plan);
        return { ...definition, checkpoint };
    }

    return {
        admin, nodes, wallet, manager, withReader, runFork,
        runBridge: (operation, plan) => executeFork(legacyForkHandler(legacyApply, config, plan), operation, plan),
        get replayed() { return replayed; }
    };
}

async function checkInvalidForkRequests(t, admin, peer, plan, operation) {
    let delegated = 0;
    const apply = legacyForkHandler(() => delegated++, config, plan);
    const node = { value: operation, from: admin.local, length: plan.admin.length };
    const invalidSignature = b4a.from(operation);
    invalidSignature[invalidSignature.length - 1] ^= 1;

    await apply([{ ...node, value: invalidSignature }], admin.view, admin);
    await apply([{ ...node, length: node.length + 1 }], admin.view, admin);
    await apply([{ ...node, from: peer.local }], admin.view, admin);
    t.is(delegated, 3, 'wrong signature, position or writer cannot request a fork');
}

async function runFirstFork(t, network) {
    const { admin, nodes, wallet } = network;
    const txv = await deriveIndexerSequenceState(admin);
    const plan = await createForkPlan(admin, config);
    t.is(plan.indexers.length, 3);
    for (const peer of nodes) {
        t.alike(await createForkPlan(peer, config), plan);
    }

    const wrongOrder = { ...plan, indexers: [...plan.indexers].reverse() };
    await t.exception(() => signForkPlan(admin, config, wrongOrder, wallet), /plan or admin position/);
    const operation = await signForkPlan(admin, config, plan, wallet);
    await checkInvalidForkRequests(t, admin, nodes[1], plan, operation);

    const checkpoint = await network.runBridge(operation, plan);
    t.not(checkpoint.system.key, plan.system.key);
    t.not(checkpoint.view.key, plan.view.key);
    t.is(checkpoint.view.hash, plan.view.hash);
    t.is(checkpoint.view.length, plan.view.length);
    for (const peer of nodes) {
        t.alike(await deriveIndexerSequenceState(peer), txv);
        t.is(await peer.view.get(EntryType.EPOCH_CURRENT), null);
        t.is(await peer.view.get('/txv/window'), null);
    }

    const invalid = { ...checkpoint, view: { ...checkpoint.view, hash: '00'.repeat(32) } };
    await t.exception(() => verifyForkCheckpoint(admin.core, admin.view.core, invalid), /mismatch/);
    await t.exception(() => createForkCheckpoint(admin, plan, admin.signedLength + 1), /signed hardfork prefix/);
    return { checkpoint, invalid, txv, plan };
}

test('Successive hardforks preserve signed state for new, returning and offline readers', async t => {
    const network = await setupForkNetwork(t);
    const { admin, nodes, manager, withReader, runFork } = network;
    const { checkpoint, invalid, txv } = await runFirstFork(t, network);
    const migrations = [];
    const hf1 = {
        id: 1,
        previousFork: null,
        name: 'first',
        checkpoint,
        async migrate({ checkpoint, set }) {
            migrations.push(checkpoint.forkId);
            await set('first', b4a.from('done'));
        }
    };

    const badFork = { ...hf1, checkpoint: invalid };
    await withReader(await t.tmp(), async (reader, attach) => {
        await t.exception(() => manager(badFork).initialize(reader, attach), /mismatch/);
        t.ok(reader.paused);
        t.is(reader.core.length, 0);
        t.is(network.replayed, 0);
        t.alike(migrations, []);
    });

    // A fresh node can obtain a signed state later than the pinned checkpoint.
    await admin.append(b4a.from('after'));
    await sync(nodes);
    await confirm(nodes, 3);
    const readerPath = await t.tmp();
    await withReader(readerPath, async (reader, attach) => {
        const first = manager(hf1);
        await first.initialize(reader, attach);
        t.ok(reader.view.core.signedLength > checkpoint.view.length);
        t.is(network.replayed, 0);
        t.alike(await reader.view.get(EntryType.ADMIN), await admin.view.get(EntryType.ADMIN));
        t.alike(await deriveIndexerSequenceState(reader), txv);
        t.alike(migrations, [1]);
        first.assertApplicable(reader.view, reader);
        t.exception(() => first.assertApplicable({ core: { length: 0 } }, reader), /before the HF1/);
        t.exception(() => first.assertApplicable(reader.view, { system: { core: { length: 0 } } }), /before the HF1/);
    });

    // The first reader stays offline across a membership change and two more forks.
    await admin.append(b4a.concat([b4a.from([0]), nodes[2].local.key]));
    await sync(nodes);
    await confirm(nodes, 3);
    await admin.append(b4a.from('another update'));
    await sync(nodes);
    await confirm(nodes, 3);
    await verifyForkCheckpoint(admin.core, admin.view.core, checkpoint);

    const hf2 = await runFork({
        id: 2,
        previousFork: 1,
        name: 'next',
        async migrate({ checkpoint, get }) {
            t.alike(await get('first'), b4a.from('done'));
            migrations.push(checkpoint.forkId);
        }
    });
    t.is(hf2.checkpoint.indexers.length, 2);

    // ACKs advance the system without writing to MSB between HF2 and HF3.
    await confirm(nodes, 2);
    const hf3 = await runFork({ id: 3, previousFork: 2, name: 'third' });
    t.is(hf3.checkpoint.view.hash, hf2.checkpoint.view.hash);
    t.is(hf3.checkpoint.view.length, hf2.checkpoint.view.length);

    await withReader(readerPath, async (reader, attach) => {
        const noConnect = () => t.fail('invalid earlier checkpoint must block fast-forward');
        await t.exception(() => manager(badFork, hf2, hf3).initialize(reader, noConnect), /mismatch/);
        t.ok(reader.paused);

        let jumps = 0;
        reader.on('fast-forward', () => jumps++);
        await manager(hf1, hf2, hf3).initialize(reader, attach);
        t.is(jumps, 1, 'a stale reader goes directly from HF1 to HF3');
        t.is(b4a.toString(reader.core.key, 'hex'), hf3.checkpoint.system.key);
        t.is(reader.view.core.length, hf3.checkpoint.view.length);
        t.alike(migrations, [1, 2]);
    });

    await withReader(readerPath, async reader => {
        await manager(hf1, hf2, hf3).initialize(reader, () => t.fail('restart should use local pins'));
        t.alike(migrations, [1, 2], 'completed local migrations survive a restart');
    });

    // A second reader restarts after failing halfway through its local migrations.
    const interruptedPath = await t.tmp();
    await withReader(interruptedPath, async (reader, attach) => {
        const failing = { ...hf2, async migrate() { throw new Error('interrupted migration'); } };
        const release = manager(hf1, failing, hf3);
        await t.exception(() => release.initialize(reader, attach), /interrupted migration/);
        t.ok(reader.paused);
        t.is(reader.core.length, 0);
        t.alike(migrations, [1, 2, 1]);
        t.exception(() => release.assertApplicable(admin.view, admin), /before the HF3/);
    });

    await withReader(interruptedPath, async (reader, attach) => {
        await manager(hf1, hf2, hf3).initialize(reader, attach);
        t.is(b4a.toString(reader.core.key, 'hex'), hf3.checkpoint.system.key);
        t.alike(migrations, [1, 2, 1, 2], 'fresh store retries only the unfinished step');
        t.is(network.replayed, 0, 'neither store applied pre-fork operations');
    });
});

test('HF001 | A store on the rotated system can fetch the remaining signed ACKs', async t => {
    const network = await setupForkNetwork(t);
    const { admin, nodes, manager, withReader } = network;
    const { checkpoint, plan } = await runFirstFork(t, network);
    const fork = { id: 1, previousFork: null, name: 'first', checkpoint };
    const path = await t.tmp();
    const mismatchPath = await t.tmp();
    const delayedPath = await t.tmp();

    // These stores have the rotated keys but miss the ACKs used for the release.
    for (const directory of [path, mismatchPath, delayedPath]) {
        await withReader(directory, (reader, attach) => manager(fork).initialize(reader, attach));
    }
    await confirm(nodes, 3);
    const later = await createForkCheckpoint(admin, plan, admin.signedLength);
    t.is(later.system.key, checkpoint.system.key);
    t.is(later.view.key, checkpoint.view.key);
    t.ok(later.system.length > checkpoint.system.length);
    const release = { ...fork, checkpoint: later };

    await withReader(await t.tmp(), async (reader, attach) => {
        await manager(release).initialize(reader, attach);
        t.ok(reader.core.signedLength >= later.system.length, 'control with an empty store');
    });
    await withReader(mismatchPath, async (reader, attach) => {
        const invalid = { ...later, system: { ...later.system, hash: '00'.repeat(32) } };
        const rejected = manager({ ...fork, checkpoint: invalid, migrate: () => t.fail('unexpected migration') });
        let disconnected = false;
        const connect = () => {
            const stop = attach();
            return () => {
                stop();
                disconnected = true;
            };
        };
        await t.exception(() => rejected.initialize(reader, connect), /checkpoint mismatch/);
        t.ok(disconnected, 'temporary replication closed on mismatch');
        t.ok(reader.paused, 'matching keys cannot authorize a different history');
        t.exception(() => rejected.assertApplicable(admin.view, admin), /before the HF1/);
    });
    await withReader(path, async (reader, attach) => {
        t.is(b4a.toString(reader.core.key, 'hex'), later.system.key);
        t.ok(reader.core.signedLength < later.system.length, 'the local signed prefix is short');
        const wrongView = { ...later, view: { ...later.view, key: plan.view.key } };
        const wrongFork = manager({ ...fork, checkpoint: wrongView });
        const noConnect = () => t.fail('a different view must block catch-up');
        await t.exception(() => wrongFork.initialize(reader, noConnect), /Unrecognized pre-fork store/);
        await manager(release).initialize(reader, attach);
        t.ok(reader.core.signedLength >= later.system.length, 'the reader caught up to the pinned ACKs');
        t.absent(reader.paused);
        await verifyForkCheckpoint(reader.core, reader.view.core, later);
    });

    await confirm(nodes, 2);
    const next = await network.runFork({ id: 2, previousFork: 1, name: 'second' });
    await withReader(delayedPath, async (reader, attach) => {
        await manager(release, next).initialize(reader, attach);
        t.is(b4a.toString(reader.core.key, 'hex'), next.checkpoint.system.key, 'a late reader can reach HF002');
        await verifyForkCheckpoint(reader.core, reader.view.core, later);
    });
    t.is(network.replayed, 0, 'catch-up never replayed pre-fork operations');
});

test('HF001 | both signed boundaries must verify before migration, including on restart', async t => {
    const network = await setupForkNetwork(t);
    const { admin, nodes, withReader } = network;
    const { checkpoint } = await runFirstFork(t, network);
    await t.exception(() => createSyncCheckpoint(admin, checkpoint, checkpoint.system.length), /signed system update/);
    await admin.append(b4a.from('after'));
    await sync(nodes);
    await confirm(nodes, 3);
    const point = await createSyncCheckpoint(admin, checkpoint, admin.signedLength);
    const readerConfig = overrideConfig({ bootstrap: admin.key, bootstrapTimeout: 5_000 });
    const path = await t.tmp();
    let migrations = 0;
    const manager = (original, target) => new HardforkManager(readerConfig, [{
        bootstrap: original.bootstrap,
        networkId: original.networkId,
        forks: [{ id: 1, previousFork: null, name: 'first', checkpoint: original, migrate: async () => { migrations++; } }],
        sync: { checkpoint: target, sources: [] }
    }]);
    const corrupt = pin => ({ ...pin, system: { ...pin.system, hash: '00'.repeat(32) } });
    const invalid = [manager(corrupt(checkpoint), point), manager(checkpoint, corrupt(point))];
    for (const release of invalid) {
        await withReader(path, async (reader, attach) => {
            await t.exception(() => release.initialize(reader, attach), /checkpoint mismatch/);
            t.ok(reader.paused);
            t.is(reader.view.core.length, 0);
            t.is(migrations, 0);
        });
    }

    await withReader(path, async (reader, attach) => {
        await manager(checkpoint, point).initialize(reader, attach);
        t.is(migrations, 1);
        t.alike(await reader.view.core.treeHash(point.view.length), await admin.view.core.treeHash(point.view.length));
    });
    const offline = () => t.fail('both checkpoints should be present locally');
    for (const release of invalid) {
        await withReader(path, async reader => {
            await t.exception(() => release.initialize(reader, offline), /checkpoint mismatch/);
            t.ok(reader.paused);
        });
    }
    await withReader(path, reader => manager(checkpoint, point).initialize(reader, offline));
    t.is(migrations, 1);
    t.is(network.replayed, 0);
});

test('HF001 | verification waits for a missing view block within bootstrapTimeout', async t => {
    const network = await setupForkNetwork(t, { bootstrapTimeout: 20_000 });
    const { admin, nodes, manager, withReader } = network;
    const { checkpoint } = await runFirstFork(t, network);
    const fork = { id: 1, previousFork: null, name: 'first', checkpoint };
    const path = await t.tmp();

    // Fast-forward reads the latest block, leaving the checkpoint block sparse.
    for (let i = 0; i < 5; i++) {
        await admin.append(b4a.from('after'));
        await sync(nodes);
    }
    await confirm(nodes, 3);

    await withReader(path, async (reader, attach) => {
        let disconnect;
        let reconnect;
        const runFastForward = reader._runFastForward.bind(reader);
        reader._runFastForward = async (...args) => {
            const result = await runFastForward(...args);
            disconnect();
            disconnect = null;
            const view = reader.store.get({ key: b4a.from(checkpoint.view.key, 'hex') });
            try {
                await view.ready();
                t.absent(await view.has(checkpoint.view.length - 1), 'the historical block needs replication');
            } finally {
                await view.close();
            }

            // Return after the verifier's default 10 s but before the configured limit.
            reconnect = setTimeout(() => { disconnect = attach(); }, 11_000);
            return result;
        };

        await manager(fork).initialize(reader, () => {
            disconnect = attach();
            return () => {
                clearTimeout(reconnect);
                disconnect?.();
            };
        });
        t.ok(!reader.paused && reader.fastForwardEnabled, 'verification resumed the reader');
        t.ok(await reader.view.core.has(checkpoint.view.length - 1), 'the historical block was restored');
    });
    await withReader(path, reader => manager(fork).initialize(reader, () => t.fail('restart should stay offline')));
});
