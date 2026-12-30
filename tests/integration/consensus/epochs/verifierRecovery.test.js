import test from 'brittle';
import sinon from 'sinon';
import { MainSettlementBus } from '../../../../src/index.js';
import Network from '../../../../src/core/network/Network.js';
import { VDF_INTERRUPTED, VDFVerifier } from '../../../../src/core/consensus/services/VDFVerifier.js';
import { overrideConfig } from '../../../helpers/config.js';
import { setupMsbAdmin } from '../../../helpers/setupApplyTests.js';
import { trackVdfProcesses } from '../../../helpers/vdf.js';
import { testKeyPair1 } from '../../../fixtures/apply.fixtures.js';
import { createConsensusNetwork, VDF_DIFFICULTY, VDF_DISCRIMINANT_BITS, waitFor } from '../helpers/consensusNetwork.js';
import { assertSignedEpoch } from '../helpers/epochAssertions.js';
import { buildSetEpochPayload } from '../../../unit/state/apply/setEpoch/setEpochScenarioHelpers.js';
import { expectedEpochWrites } from '../../../unit/state/apply/setEpoch/setEpochHandlerBranchTestHelpers.js';

function connect(writer, reader) {
    const left = writer.replicate(true);
    const right = reader.replicate(false);
    left.pipe(right).pipe(left);
    return () => {
        left.destroy();
        right.destroy();
    };
}

// Keep storage and the MSB lifecycle real. Tests connect peers with local replication streams.
function stubNetwork(t, closeBus) {
    const open = sinon.stub(Network.prototype, '_open').resolves();
    const close = sinon.stub(Network.prototype, '_close').resolves();
    t.teardown(async () => {
        try {
            await closeBus();
        } finally {
            open.restore();
            close.restore();
        }
    }, { force: true, order: -1 });
    return { open, close };
}

test('MSB cancels an active verifier while the network is still starting', async t => {
    const msb = new MainSettlementBus(overrideConfig({
        storesDirectory: await t.tmp(), enableRoleRequester: false, enableWallet: false
    }));
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { open, close } = stubNetwork(t, () => {
        resume.resolve();
        return msb.close();
    });
    open.callsFake(() => {
        entered.resolve();
        return resume.promise;
    });
    const opening = msb.ready();
    await entered.promise;
    const children = await trackVdfProcesses(t);
    const verifier = new VDFVerifier({
        workerUrl: new URL('../../../fixtures/vdf-verifier-process.js', import.meta.url),
        timeoutMs: 1000
    });
    msb.state._vdfVerifier = verifier;
    const result = verifier.verify(Buffer.from('hang'), 100, Buffer.alloc(260), 1024).catch(error => error);
    await waitFor('active verifier', () => children().length > 0);
    const closing = msb.close();
    const failure = await result;
    resume.resolve();
    await Promise.all([opening, closing]);

    t.is(failure.message, 'VDF verifier closed', 'shutdown cancels the worker before network readiness');
    t.is(children().length, 1, 'no retries after shutdown');
    t.ok(children()[0].stdout.destroyed);
    t.is(msb.replicationStatus().stall, null, 'the replication guard never started');
    t.ok(msb.state.closed && close.calledOnce);
});

async function openReplica(t, source) {
    const msb = new MainSettlementBus(overrideConfig({
        storesDirectory: await t.tmp(), bootstrap: source.writingKey, enableRoleRequester: false, enableWallet: false,
    }));
    let disconnect;
    const { open, close } = stubNetwork(t, async () => {
        disconnect?.();
        await msb.close();
    });
    await msb.ready();
    const original = msb.state;
    const reader = original.base;
    reader.fastForwardEnabled = false;
    disconnect = connect(source.base, reader);
    await waitFor('signed genesis on reader', async () => await original.getCurrentEpoch() === 0n);
    const length = reader.view.core.length;
    const penalty = sinon.spy(original, '_validatorPenaltyApply');
    const enqueue = sinon.spy(original._stateEventQueue, 'enqueue');
    let interruption;
    reader.once('interrupt', reason => {
        interruption = { reason, length: reader.view.core.length };
    });

    async function recover(verify, epoch) {
        await waitFor('reader interrupt', () => interruption);
        t.alike(interruption, { reason: VDF_INTERRUPTED, length }, 'no partial epoch write');
        t.absent(penalty.called, 'no writer penalty on a local failure');
        t.ok(enqueue.getCalls().every(call => call.calledBefore(verify.firstCall)), 'no events from the interrupted batch');
        disconnect();
        await waitFor('MSB reopened', () => msb.state !== original && msb.state.opened && open.calledTwice);
        t.ok(original.closed && reader.closed, 'old handles closed before replay');
        t.is(close.callCount, 1, 'old network closed exactly once');
        const reopened = msb.state.base;
        reopened.fastForwardEnabled = false;
        disconnect = connect(source.base, reopened);
        await waitFor('signed epoch after recovery', async () => await msb.state.getCurrentEpoch() === epoch);
        t.alike(await msb.state.getEpoch(epoch), await source.getEpoch(epoch));
        const signedLength = source.getSignedLength();
        t.is(msb.state.getSignedLength(), signedLength);
        t.alike(await reopened.view.core.treeHash(signedLength), await source.base.view.core.treeHash(signedLength),
            'entire signed view matches the source');
        return msb.state;
    }

    return { original, recover };
}

test('SET_EPOCH interrupts on verifier exhaustion and MSB replays the same signed view after reopening', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 3 });
    const { original, recover } = await openReplica(t, network.proposer.state);
    original._vdfVerifier = new VDFVerifier({
        workerUrl: new URL('../../../fixtures/vdf-verifier-process.js', import.meta.url)
    });
    const verify = sinon.spy(original._vdfVerifier, 'verify');
    const round = network.startRound();
    await assertSignedEpoch(t, network);
    await waitFor('first round to finish', () => round.completed);
    const recovered = await recover(verify, 1n);
    t.ok(verify.calledOnce);

    network.startRound();
    await assertSignedEpoch(t, network, { epoch: 2n });
    await waitFor('next signed epoch on recovered replica', async () => await recovered.getCurrentEpoch() === 2n);
    t.alike(await recovered.getEpoch(2n), await network.proposer.state.getEpoch(2n), 'replication continues after replay');
});

test('MSB rechecks both proofs when the second SET_EPOCH interrupts a single batch', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 3 });
    const source = network.proposer.state;
    const options = {
        proposerNode: network.proposer,
        approverNodes: [network.nodes[1]],
        vdfDifficulty: VDF_DIFFICULTY,
        vdfDiscriminantSize: VDF_DISCRIMINANT_BITS
    };
    const first = await buildSetEpochPayload(network, { ...options, previousEpochHash: await source.getEpoch(0n) });
    const { recordHash } = await expectedEpochWrites(first);
    const second = await buildSetEpochPayload(network, { ...options, epoch: 2n, previousEpochHash: recordHash });
    const { original, recover } = await openReplica(t, source);
    const verify = sinon.stub(original._vdfVerifier, 'verify').callThrough();
    verify.onSecondCall().rejects(new Error('Verifier unavailable for the second proof'));
    // Observe the replacement verifier even if replay starts during State.ready().
    const replay = sinon.spy(VDFVerifier.prototype, 'verify');
    t.teardown(() => replay.restore(), { force: true });

    await source.append([first, second]);
    await assertSignedEpoch(t, network, { epoch: 2n });
    const recovered = await recover(verify, 2n);
    t.is(verify.callCount, 2);
    t.is(await verify.firstCall.returnValue, true, 'first proof passed before the interruption');
    const calls = replay.getCalls().filter(call => call.thisValue === recovered._vdfVerifier);
    t.alike(calls.slice(0, 2).map(call => call.args), verify.args, 'both original proofs replay in order');
    t.alike(await recovered.getEpoch(1n), recordHash, 'the first epoch was committed on replay');
});

test('MSB leaves an interrupted local SET_EPOCH unpublished until a new append succeeds', async t => {
    let admin;
    stubNetwork(t, () => admin?.msb.close());
    admin = await setupMsbAdmin(testKeyPair1, await t.tmp(), {
        enableInteractiveMode: false, enableRoleRequester: false, enableWallet: true,
        enableLogTimestamp: false, enableTxApplyLogs: false
    });
    const { msb, wallet } = admin;
    await msb.handleEpochGenesisInitialization({
        schemaVersion: 1, configData: { difficulty: VDF_DIFFICULTY, discriminantBitSize: VDF_DISCRIMINANT_BITS }
    });
    const original = msb.state;
    const payload = await buildSetEpochPayload({ adminBootstrap: { wallet, base: original.base } }, {
        approverNodes: [], vdfDifficulty: VDF_DIFFICULTY, vdfDiscriminantSize: VDF_DISCRIMINANT_BITS
    });
    const length = original.base.local.length;
    const interrupted = sinon.spy();
    original.base.once('interrupt', interrupted);
    sinon.stub(original._vdfVerifier, 'verify').rejects(new Error('Verifier unavailable'));

    await t.exception(original.append(payload), /Autobase is closing/);
    await waitFor('local indexer to reopen', () => msb.state !== original && msb.state.opened);
    t.ok(interrupted.calledOnceWithExactly(VDF_INTERRUPTED));
    t.ok(original.closed);
    t.alike(msb.state.writingKey, original.writingKey);
    t.is(msb.state.base.local.length, length, 'the failed append never reached the local feed');
    t.is(await msb.state.getCurrentEpoch(), 0n, 'recovery does not resubmit an unpublished operation');

    t.is(await msb.state.append(payload), length + 1);
    t.is(await msb.state.getCurrentEpoch(), 1n, 'the recovered indexer can commit the next epoch');
});
