import test from 'brittle';
import sinon from 'sinon';
import createTestnet from 'hyperdht/testnet.js';
import Network from '../../../../src/core/network/Network.js';
import EpochCoordinatorService from '../../../../src/core/consensus/services/EpochCoordinatorService.js';
import { CustomEventType } from '../../../../src/utils/constants.js';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';

for (const promote of [true, false]) {
    test(`fast-forward across a local indexer ${promote ? 'promotion starts' : 'demotion stops'} epoch coordination`, async t => {
        const testnet = await createTestnet(3);
        const opened = sinon.spy(EpochCoordinatorService.prototype, '_open');
        let network;
        t.teardown(async () => {
            opened.restore();
            try {
                await network?.close();
            } finally {
                await testnet.destroy();
            }
        }, { order: -1, force: true });

        const peers = await createConsensusNetwork(t, {
            nodeCount: 3, indexerCount: promote ? 2 : 3, prepareConnections: false,
            timings: { epochInterval: 600_000 },
        });
        const [admin, other, peer] = peers.nodes;
        const online = [admin, other];
        const { state, wallet, config, store } = peer;
        const { base } = state;
        if (promote) {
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
        const coordinator = opened.firstCall.thisValue;
        await waitFor('initial scheduler state', () => coordinator.isSchedulerRunning === !promote);
        t.is(state.isIndexer(), !promote);

        const applied = sinon.spy();
        state.on(promote ? CustomEventType.IS_INDEXER : CustomEventType.IS_NON_INDEXER, applied);
        const forwarded = sinon.spy();
        base.on('fast-forward', forwarded);
        for (const node of online) await peers.disconnect(peer, node);
        await peers.appendAdmin((factory, validity) => promote
            ? factory.buildCompleteAddIndexerMessage(admin.wallet.address, wallet.address, validity)
            : factory.buildCompleteRemoveIndexerMessage(admin.wallet.address, wallet.address, validity));
        await peers.waitForReplication('signed role change', async () =>
            (await admin.state.getNodeEntry(wallet.address))?.isIndexer === promote &&
            (await other.state.getNodeEntry(wallet.address))?.isIndexer === promote, online);

        // Build the gap on the new system core so the jump includes the change itself.
        const afterChange = admin.state.base.signedLength;
        for (let i = 0; i < base.fastForwardMinimum; i++) await admin.state.append(null);
        await peers.waitForReplication('signed fast-forward target', () =>
            admin.state.base.signedLength >= afterChange + base.fastForwardMinimum, online);

        // Let replication fetch the new checkpoint before normal replay can process the operation.
        base.pause();
        try {
            for (const node of online) await peers.reconnect(peer, node);
            await waitFor('fast-forward to the new system', () => base.fastForwardTo?.key.equals(admin.state.base.core.key));
        } finally {
            base.resume();
        }
        await peers.waitForReplication('local role after fast-forward', async () =>
            state.isIndexer() === promote && (await state.getNodeEntry(wallet.address))?.isIndexer === promote);
        t.ok(forwarded.called, 'Autobase performed a fast-forward');
        t.absent(applied.called, 'the membership operation was skipped');
        // Loading the signed epoch and starting the VDF service can outlive replication.
        await waitFor('scheduler to follow the new role', () => coordinator.isSchedulerRunning === promote);
        t.is(coordinator.coordinationEnabled, promote);
    });
}
