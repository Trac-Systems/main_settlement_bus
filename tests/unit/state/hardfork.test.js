import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import { createConfig, ENV } from '../../../src/config/env.js';
import { releases } from '../../../src/core/hardfork/forks/index.js';
import { HardforkManager } from '../../../src/core/hardfork/HardforkManager.js';
import { HardforkRegistry } from '../../../src/core/hardfork/HardforkRegistry.js';
import { ForkExecutor } from '../../../src/core/hardfork/ForkExecutor.js';
import { verifyViewContinuity } from '../../../src/core/hardfork/CheckpointVerifier.js';
import { retryStartupDiscovery } from '../../../src/core/network/shared/swarmOptions.js';

const key = n => b4a.toString(b4a.alloc(32, n), 'hex');
const network = { bootstrap: key(10), networkId: 1 };
const config = { bootstrap: b4a.from(network.bootstrap, 'hex'), networkId: network.networkId };

if (typeof globalThis.Bare === 'undefined') {
    test('The regular swarm retries an empty startup lookup until a connection or one minute', async t => {
        const refresh = sinon.stub().resolves();
        const swarm = { connections: new Set(), status: () => ({ refresh }) };
        const clock = sinon.useFakeTimers();
        try {
            const stop = retryStartupDiscovery(swarm, config.bootstrap, { untilConnected: true });
            await clock.tickAsync(5_000);
            t.is(refresh.callCount, 1);
            swarm.connections.add({});
            await clock.tickAsync(10_000);
            t.is(refresh.callCount, 1);
            stop();
            swarm.connections.clear();
            refresh.resetHistory();
            const cancel = retryStartupDiscovery(swarm, config.bootstrap, { untilConnected: true });
            await clock.tickAsync(90_000);
            t.is(refresh.callCount, 12);
            cancel();
        } finally {
            clock.restore();
        }
    });

    test('Checkpoint replication uses the configured transport limits and stays client-only', async t => {
        const { default: esmock } = await import('esmock');
        const swarm = { on: sinon.spy(), join: sinon.spy(), destroy: sinon.stub().resolves() };
        const Hyperswarm = sinon.stub().returns(swarm);
        const { replicateCheckpoint } = await esmock('../../../src/core/hardfork/openCheckpoint.js', {
            hyperswarm: Hyperswarm
        });

        for (const homeRouter of [true, false]) {
            const config = createConfig(ENV.DEVELOPMENT, {
                homeRouter, maxPeers: 64, maxParallel: 2, maxClientConnections: 8, maxServerConnections: 6
            });
            const disconnect = replicateCheckpoint({}, config);
            t.alike(Hyperswarm.lastCall.args[0], {
                bootstrap: config.dhtBootstrap,
                maxPeers: homeRouter ? 32 : 64,
                maxParallel: 2,
                maxClientConnections: 8,
                maxServerConnections: 6,
                randomPunchInterval: homeRouter ? Infinity : undefined,
                deferRandomPunch: homeRouter ? true : undefined
            });
            t.alike(swarm.join.lastCall.args, [config.channel, { client: true, server: false }]);
            await disconnect();
        }
        t.is(swarm.destroy.callCount, 2);
    });

    test('Checkpoint discovery retries an empty lookup and stops when the temporary swarm closes', async t => {
        const { default: esmock } = await import('esmock');
        const refresh = sinon.stub().onFirstCall().rejects(new Error('lookup unavailable')).resolves();
        const swarm = {
            on: sinon.spy(), join: sinon.spy(), destroy: sinon.stub().resolves(),
            status: sinon.stub().returns({ refresh })
        };
        const { replicateCheckpoint } = await esmock('../../../src/core/hardfork/openCheckpoint.js', {
            hyperswarm: sinon.stub().returns(swarm)
        });
        const config = createConfig(ENV.DEVELOPMENT);
        const clock = sinon.useFakeTimers();
        try {
            const disconnect = replicateCheckpoint({}, config);
            await clock.tickAsync(10_000);
            t.is(refresh.callCount, 2);
            t.is(swarm.status.lastCall.args[0], config.channel);
            await disconnect();
            await clock.tickAsync(10_000);
            t.is(refresh.callCount, 2);
            t.is(swarm.destroy.callCount, 1);
        } finally {
            clock.restore();
        }
    });
}

function fork(id) {
    const previousFork = id === 1 ? null : id - 1;
    return {
        id,
        previousFork,
        name: `fork-${id}`,
        checkpoint: {
            ...network,
            forkId: id,
            previousFork,
            system: { key: key(id), hash: key(id + 10), length: 10 * id },
            view: { key: key(id + 20), hash: key(id + 30), length: 5 * id },
            indexers: [key(50), key(51)],
            admin: { key: key(50), length: id }
        }
    };
}

test('Hardfork registry selects the most recent signed boundary and snapshots release data', t => {
    const forks = [fork(1), fork(2), fork(3)];
    const registry = new HardforkRegistry({ ...network, forks });

    // Mutating the input after construction must leave the registry unchanged.
    forks[2].checkpoint.indexers.reverse();
    forks[2].checkpoint.system.length = 5;

    t.is(registry.atSignedLength(9), null);
    t.is(registry.atSignedLength(10).id, 1);
    t.is(registry.atSignedLength(29).id, 2);
    t.is(registry.atSignedLength(30), registry.active);
    t.is(registry.atSignedLength(1000), registry.active);
    t.alike(registry.active, fork(3));
    t.is(registry.transition, null);
});

test('Hardfork registry rejects incomplete, unrelated or inconsistent checkpoints', t => {
    const first = fork(1);
    const second = fork(2);
    const registry = (...forks) => new HardforkRegistry({ ...network, forks });

    t.exception(() => registry(), /Invalid hardfork release/);
    t.exception(() => registry({ ...first, checkpoint: null }), /Missing signed/);
    t.exception(() => registry(first, first), /predecessor/);
    t.exception(() => registry(first, fork(3)), /predecessor/);
    t.exception(() => registry(first, { ...second, migrate: true }), /definition/);

    const { view, system } = second.checkpoint;
    const withCheckpoint = changes => registry(first, {
        ...second,
        checkpoint: { ...second.checkpoint, ...changes }
    });

    const invalidRecords = [
        { forkId: 3 },
        { previousFork: null },
        { networkId: 2 },
        { bootstrap: key(9) },
        { indexers: [key(50), key(50)] },
        { indexers: [key(51)] },
        { view: { ...view, hash: 'bad' } },
        { system: { ...system, length: 1.5 } }
    ];
    for (const changes of invalidRecords) {
        t.exception(() => withCheckpoint(changes), /Invalid hardfork pin/);
    }

    const inconsistentHistory = [
        { system: { ...system, length: first.checkpoint.system.length } },
        { system: { ...system, key: first.checkpoint.system.key } },
        { view: { ...view, length: first.checkpoint.view.length } },
        { view: { ...view, length: 1 } }
    ];
    for (const changes of inconsistentHistory) {
        t.exception(() => withCheckpoint(changes), /Inconsistent/);
    }

    const unchanged = { ...first.checkpoint.view, key: view.key };
    t.alike(withCheckpoint({ view: unchanged }).active.checkpoint.view, unchanged);
});

test('A later synchronization point preserves the fork identity and pins the legacy core pair', t => {
    const first = fork(1);
    const { checkpoint } = first;
    const point = { ...checkpoint, system: { ...checkpoint.system, length: 14, hash: key(70) } };
    const source = {
        ...checkpoint,
        system: { key: key(71), length: 8, hash: key(72) },
        view: { ...checkpoint.view, key: key(73) }
    };
    const make = (changes = {}, sources = [source]) => new HardforkRegistry({
        ...network, forks: [first], sync: { checkpoint: { ...point, ...changes }, sources }
    });
    const registry = make();
    t.alike(registry.active.checkpoint, checkpoint);
    t.alike(registry.sync.checkpoint, point);
    t.alike(registry.atSignedLength(14), first);
    t.exception(() => make({ forkId: 2 }), /pin/);
    t.exception(() => make({ admin: { ...point.admin, length: 2 } }), /synchronization point/);
    t.exception(() => make({ system: checkpoint.system }), /synchronization point/);
    t.exception(() => make({ view: { ...point.view, hash: key(74) } }), /synchronization point/);
    t.exception(() => make({}, [{ ...source, networkId: 2 }]), /pin/);
    t.exception(() => make({}, [source, source]), /synchronization source/);
    t.exception(() => make({}, [checkpoint]), /synchronization source/);
    source.system.key = key(75);
    point.system.length = 99;
    t.is(registry.sync.sources[0].system.key, key(71));
    t.is(registry.sync.checkpoint.system.length, 14);
});

test('Only the planned successor can run in a transitional release', t => {
    const { checkpoint, ...next } = fork(2);
    const plan = { ...checkpoint, admin: { ...checkpoint.admin, address: 'admin' } };
    const transition = (definition, proposedPlan) => new HardforkRegistry({
        ...network,
        forks: [fork(1)],
        transition: { fork: definition, plan: proposedPlan }
    });

    t.alike(transition(next, plan).transition, { fork: next, plan });
    t.exception(() => transition(next, { ...plan, previousFork: null }), /pin/);
    t.exception(() => transition(next, { ...plan, networkId: 2 }), /pin/);
    t.exception(() => transition(fork(2), plan), /transitional fork plan/);
    t.exception(() => transition(next, checkpoint), /transitional fork plan/);
    t.exception(() => new ForkExecutor(next).wrapApply(() => {}, config, fork(1).checkpoint), /identity/);
});

test('A bootstrap override cannot move the mainnet fork to the development network', t => {
    const mainnet = createConfig(ENV.MAINNET);
    const development = createConfig(ENV.DEVELOPMENT);
    const overridden = createConfig(ENV.MAINNET, { bootstrap: development.bootstrap });
    const bootstrap = b4a.toString(mainnet.bootstrap, 'hex');
    const mainnetReleases = releases.filter(entry => entry.bootstrap === bootstrap);

    t.is(mainnetReleases.length, 1);
    t.is(mainnetReleases[0]?.networkId, mainnet.networkId);
    t.absent(new HardforkManager(overridden, mainnetReleases).enabled);
});

test('Hardfork manager gates apply until the configured network and checkpoint are verified', async t => {
    const release = { ...network, forks: [fork(1)] };
    const apply = () => t.fail('apply must not run');

    const other = new HardforkManager({ ...config, bootstrap: b4a.alloc(32) }, [release]);
    t.absent(other.enabled);
    t.is(other.wrapApply(apply), apply);
    await other.initialize(null);

    t.exception(() => new HardforkManager(config, [release, release]), /Ambiguous/);
    t.exception(() => new HardforkManager({ ...config, networkId: 2 }, [release]), /wrong network/);

    const manager = new HardforkManager(config, [release]);
    const base = { key: config.bootstrap, core: { length: 5, signedLength: 5 } };
    await t.exception(() => manager.initialize(base), /paused/);
    base.paused = true;
    await t.exception(() => manager.initialize(base), /Unrecognized pre-fork store/);
    const core = { length: 1000 };
    t.exception(() => manager.wrapApply(apply)([], { core }, { system: { core } }), /before the HF1/);
});

test('Advancing checks the complete local view including writes after the old fork', async t => {
    const timeouts = [];
    const core = (length, hash) => ({
        length,
        signedLength: length,
        async get(index, options) {
            t.is(index, 6);
            timeouts.push(options.timeout);
        },
        async treeHash(prefixLength) {
            t.is(prefixLength, 7);
            return b4a.alloc(32, hash);
        }
    });

    const local = core(7, 1);
    await verifyViewContinuity(local, core(10, 1), { timeout: 18_000 });
    t.alike(timeouts, [18_000, 18_000], 'both signed prefixes use the configured timeout');
    await t.exception(() => verifyViewContinuity(local, core(10, 2)), /divergent/);
    await t.exception(() => verifyViewContinuity(local, core(6, 1)), /divergent/);
    await t.exception(() => verifyViewContinuity({ ...local, length: 8 }, core(10, 1)), /unsigned/);
});
