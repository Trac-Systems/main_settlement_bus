import test from 'brittle';
import sinon from 'sinon';
import createTestnet from 'hyperdht/testnet.js';
import Network from '../../../../src/core/network/Network.js';
import EpochCoordinatorService from '../../../../src/core/consensus/services/EpochCoordinatorService.js';
import { ConsensusResultCode, CustomEventType } from '../../../../src/utils/constants.js';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';

async function setup(t, { nodeCount, indexerCount }) {
    const testnet = await createTestnet(3);
    let network;
    t.teardown(async () => {
        try {
            await network?.close();
        } finally {
            await testnet.destroy();
        }
    }, { order: -1, force: true });

    const peers = await createConsensusNetwork(t, {
        nodeCount, indexerCount, prepareConnections: false,
        timings: { epochInterval: 600_000 },
    });
    const [admin, , peer] = peers.nodes;
    const online = peers.nodes.filter(node => node !== peer);
    const { state, wallet, config, store } = peer;
    if (!state.isIndexer()) {
        // A writer without a first entry would remain a pending indexer while offline.
        await state.append(null);
        await peers.waitForReplication('writer entry', async () =>
            (await admin.state.base.system.get(state.writingKey))?.length > 0
        );
    }

    Object.defineProperty(config, 'dhtBootstrap', {
        value: testnet.bootstrap.map(({ host, port }) => `${host}:${port}`),
    });
    network = new Network(state, store, config, wallet);
    sinon.stub(network.validatorObserverService, 'start').resolves();
    await network.ready();
    return { peers, peer, online, network };
}

async function fastForward({ peers, peer, online }, beforeResume) {
    const { base } = peer.state;
    const admin = peers.proposer;
    const forwarded = sinon.spy();
    base.on('fast-forward', forwarded);

    // Build the gap on the new system core so the jump includes the change itself.
    const afterChange = admin.state.base.signedLength;
    for (let i = 0; i < base.fastForwardMinimum; i++) await admin.state.append(null);
    await peers.waitForReplication('signed fast-forward target', () =>
        admin.state.base.signedLength >= afterChange + base.fastForwardMinimum, online);

    // Let replication fetch the new checkpoint before normal replay can process the operation.
    base.pause();
    try {
        for (const node of online) await peers.reconnect(peer, node);
        await beforeResume?.();
        await waitFor('fast-forward to the new system', () => base.fastForwardTo?.key.equals(admin.state.base.core.key));
    } finally {
        base.resume();
    }
    await waitFor('Autobase fast-forward completion', () => forwarded.called);
}

for (const promote of [true, false]) {
    test(`fast-forward across a local indexer ${promote ? 'promotion starts' : 'demotion stops'} epoch coordination`, async t => {
        const opened = sinon.spy(EpochCoordinatorService.prototype, '_open');
        t.teardown(() => opened.restore(), { force: true });
        const context = await setup(t, { nodeCount: 3, indexerCount: promote ? 2 : 3 });
        const { peers, peer, online } = context;
        const { state, wallet } = peer;
        const coordinator = opened.firstCall.thisValue;
        await waitFor('initial scheduler state', () => coordinator.isSchedulerRunning === !promote);
        t.is(state.isIndexer(), !promote);

        const applied = sinon.spy();
        state.on(promote ? CustomEventType.IS_INDEXER : CustomEventType.IS_NON_INDEXER, applied);
        for (const node of online) await peers.disconnect(peer, node);
        if (promote) await peers.addIndexer(peer, online);
        else await peers.removeIndexer(peer, online);
        await fastForward(context);
        await peers.waitForReplication('local role after fast-forward', async () =>
            state.isIndexer() === promote && (await state.getNodeEntry(wallet.address))?.isIndexer === promote);
        t.absent(applied.called, 'the membership operation was skipped');
        // Loading the signed epoch and starting the VDF service can outlive replication.
        await waitFor('scheduler to follow the new role', () => coordinator.isSchedulerRunning === promote);
        t.is(coordinator.coordinationEnabled, promote);
    });
}

test('fast-forward across a remote demotion frees the connection slot for a new indexer', async t => {
    const context = await setup(t, { nodeCount: 6, indexerCount: 5 });
    const { peers, peer, online, network } = context;
    const demoted = peers.nodes[1];
    const replacement = peers.nodes[5];
    const manager = network.indexerConnectionManager;
    // Use the fixture's Noise links for discovery while keeping the real consensus sessions.
    sinon.stub(network, 'tryConnect').callsFake(async publicKey => {
        const node = online.find(node => node.wallet.publicKey.toString('hex') === publicKey);
        await manager.add(node.wallet.publicKey, peers.connectionFrom(peer, node));
    });

    const applied = sinon.spy();
    peer.state.on(CustomEventType.IS_NON_INDEXER, applied);
    for (const node of online) await peers.disconnect(peer, node);
    await peers.removeIndexer(demoted, online);
    await fastForward(context, async () => {
        // Discovery still sees the previous membership until the checkpoint is installed.
        await manager.connect();
        t.ok(manager.maxConnectionsReached());
        t.ok(manager.connected(demoted.wallet.publicKey));
    });
    await peers.waitForReplication('signed remote demotion', async () =>
        (await peer.state.getNodeEntry(demoted.wallet.address))?.isIndexer === false);
    t.ok(peer.state.isIndexer(), 'the local role did not change');
    t.absent(applied.called, 'the demotion was skipped');
    await waitFor('demoted indexer removed from the pool', () => !manager.connected(demoted.wallet.publicKey));

    await peers.addIndexer(replacement);
    // Channel admission is non-blocking and the signed view can still be sparse after a jump.
    await waitFor('session with the promoted indexer', async () => {
        await manager.connect();
        return manager.connected(replacement.wallet.publicKey);
    });
    const expected = online.filter(node => node !== demoted).map(node => node.wallet.publicKey.toString('hex'));
    t.alike(manager.connectedPeers().sort(), expected.sort(), 'the pool matches the current indexers');
    await peers.openOperations(peer);
    const proposal = await peers.createProofProposal(peer);
    const response = await manager.send(replacement.wallet.publicKey, proposal);
    t.is(response.resultCode, ConsensusResultCode.OK);
    t.ok(response.approval?.approval_sig, 'the new indexer returned a signed approval');
});
