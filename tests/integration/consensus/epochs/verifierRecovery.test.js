import test from 'brittle';
import sinon from 'sinon';
import { MainSettlementBus } from '../../../../src/index.js';
import Network from '../../../../src/core/network/Network.js';
import { VDF_INTERRUPTED, VDFVerifier } from '../../../../src/core/consensus/services/VDFVerifier.js';
import { overrideConfig } from '../../../helpers/config.js';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';
import { assertSignedEpoch } from '../helpers/epochAssertions.js';

function connect(writer, reader) {
    const left = writer.replicate(true);
    const right = reader.replicate(false);
    left.pipe(right).pipe(left);
    return () => {
        left.destroy();
        right.destroy();
    };
}

test('SET_EPOCH interrupts on verifier exhaustion and MSB replays the same signed view after reopening', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 3 });
    const source = network.proposer.state;
    const storesDirectory = await t.tmp();

    // Replace discovery with a local replication stream. Keep storage and the MSB lifecycle real.
    const msb = new MainSettlementBus(overrideConfig({
        storesDirectory, bootstrap: source.writingKey, enableRoleRequester: false, enableWallet: false,
    }));
    const open = sinon.stub(Network.prototype, '_open').resolves();
    const close = sinon.stub(Network.prototype, '_close').resolves();
    let disconnect;
    t.teardown(async () => {
        try {
            disconnect?.();
            await msb.close();
        } finally {
            open.restore();
            close.restore();
        }
    }, { force: true });
    await msb.ready();
    const original = msb.state;
    const reader = original.base;
    reader.fastForwardEnabled = false;
    disconnect = connect(source.base, reader);
    await waitFor('signed genesis on reader', async () => await original.getCurrentEpoch() === 0n);
    const length = reader.view.core.length;
    const penalty = sinon.spy(original, '_validatorPenaltyApply');
    const enqueue = sinon.spy(original._stateEventQueue, 'enqueue');
    original._vdfVerifier = new VDFVerifier({
        workerUrl: new URL('../../../fixtures/vdf-verifier-process.js', import.meta.url)
    });
    const verify = sinon.spy(original._vdfVerifier, 'verify');
    let interruption;
    reader.once('interrupt', reason => {
        interruption = { reason, length: reader.view.core.length };
    });
    network.startRound();
    await assertSignedEpoch(t, network);
    await waitFor('reader interrupt', () => interruption);
    t.alike(interruption, { reason: VDF_INTERRUPTED, length }, 'no partial epoch write');
    t.absent(penalty.called, 'no writer penalty on a local failure');
    t.ok(verify.calledOnce);
    t.ok(enqueue.getCalls().every(call => call.calledBefore(verify.firstCall)), 'no events from the interrupted batch');
    disconnect();
    await waitFor('MSB reopened', () => msb.state !== original && msb.state.opened && open.calledTwice);
    t.ok(original.closed && reader.closed, 'old handles closed before replay');
    t.is(close.callCount, 1, 'old network closed exactly once');
    const reopened = msb.state.base;
    reopened.fastForwardEnabled = false;
    disconnect = connect(source.base, reopened);
    await waitFor('signed epoch after recovery', async () => await msb.state.getCurrentEpoch() === 1n);
    t.alike(await msb.state.getEpoch(1n), await source.getEpoch(1n));
    const signedLength = source.getSignedLength();
    t.is(msb.state.getSignedLength(), signedLength);
    t.alike(await reopened.view.core.treeHash(signedLength), await source.base.view.core.treeHash(signedLength),
        'entire signed view matches the source');
});
