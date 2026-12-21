import {
    EpochAppenderSelectionPhase,
    EpochAppendOutcome,
    EpochAppenderVoteStatus,
} from '../../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionState.js';
import test from 'brittle';
import sinon from 'sinon';
import b4a from 'b4a';
import {
    EpochAppenderSelector,
} from '../../../../../src/core/consensus/epochAppenderSelection/EpochAppenderSelector.js';
import { EpochAppenderSelectionErrorCode } from '../../../../../src/core/consensus/epochAppenderSelection/EpochAppenderSelectionError.js';
import { EpochCoordinationRound } from '../../../../../src/core/consensus/services/EpochCoordinationRound.js';
import { CustomEventType } from '../../../../../src/utils/constants.js';
import { CONFIG, makeState, makeOperations } from '../epochCoordinatorTestHelpers.js';
import { uint64ToBuffer } from '../../../../../src/utils/buffer.js';

async function setup(t, members = 1, monitor = false) {
    const clock = sinon.useFakeTimers();
    const state = makeState();
    const operations = makeOperations();
    const next = sinon.spy();
    const logger = { error: sinon.spy(), warn: sinon.spy() };
    const payloads = [];
    const writes = [];
    const publicKey = '01'.repeat(32);
    let outcome = EpochAppendOutcome.UNKNOWN;
    let selectionState;
    const snapshot = {
        networkId: 1, bootstrap: '0b'.repeat(32), targetEpoch: '6',
        parentHash: 'aa'.repeat(32), membershipContext: '0c'.repeat(32), configHash: '0d'.repeat(32),
        members: Array.from({ length: members }, (_, i) => ({
            writerKey: b4a.alloc(32, i + 1).toString('hex'),
            publicKey: b4a.alloc(32, i + 1).toString('hex'),
        })),
        currentWriterKeys: [state.writingKey.toString('hex')],
    };
    state.getEpochAppenderSelectionContext = sinon.stub().callsFake(async () => ({ ...snapshot }));
    const readOutcome = sinon.stub().callsFake(async () => ({ status: outcome }));
    const selectionOperations = {
        load: async () => selectionState, save: async value => { selectionState = value; },
        readContext: state.getEpochAppenderSelectionContext, readOutcome,
        sendRequest: () => new Promise(() => {}),
    };
    const selector = new EpochAppenderSelector(publicKey, selectionOperations, 100, CONFIG.epochSignatureTimeout, monitor);
    operations.appendSetEpoch.callsFake(async (payload, authorizeEpochAppend) => {
        await authorizeEpochAppend({ writerKey: state.writingKey.toString('hex'), from: writes.length });
        payloads.push(payload);
        return new Promise((resolve, reject) => writes.push({ resolve, reject }));
    });
    const rounds = [];
    t.teardown(async () => {
        await Promise.all(rounds.map(instance => instance.cancel()));
        for (const write of writes) write.resolve();
        await selector.close();
        clock.restore();
    });
    // The existing proof-building fixture normally uses a real address. VDF computation
    // is mocked here but challenge construction still needs its binary representation.
    const { testKeyPair1 } = await import('../../../../fixtures/apply.fixtures.js');
    const { WalletProvider } = await import('trac-wallet');
    const { config } = await import('../../../../helpers/config.js');
    const wallet = await new WalletProvider(config).fromSecretKey(testKeyPair1.secretKey);
    function createRound() {
        const instance = new EpochCoordinationRound({
            state, operations, config: CONFIG, wallet, manager: { connect: async () => {} },
            logger, intervalMs: CONFIG.epochInterval, appenderSelector: selector,
        });
        rounds.push(instance);
        return instance;
    }
    return {
        clock, state, operations, selector, selectionOperations, createRound, next, logger, payloads, writes, readOutcome,
        setOutcome: value => { outcome = value; },
    };
}

async function racePeerGrantWithCancel(t, failureCode) {
    const f = await setup(t, 3);
    f.selectionOperations.sendRequest = async (_peer, request) => ({
        ...request, voteStatus: EpochAppenderVoteStatus.GRANTED, observedCounter: request.logicalCounter, vote: request,
    });
    const writer = Promise.withResolvers();
    f.operations.appendSetEpoch.onFirstCall().callsFake(async (_payload, authorize) => {
        await writer.promise;
        await authorize({ writerKey: f.state.writingKey.toString('hex'), from: 0 });
    });
    await f.createRound().run(f.next);
    const { request } = f.selector.activeReservation;
    const peerRequest = {
        ...request, requester: request.members[1].publicKey, requestId: 'peer',
        logicalCounter: request.logicalCounter + 1n,
    };

    // Hold the BUSY vote's save so the next peer request queues ahead of cancel().
    const save = Promise.withResolvers();
    sinon.stub(f.selectionOperations, 'save').callThrough().onFirstCall().returns(save.promise);
    const cancel = sinon.spy(f.selector, 'cancel');
    const busy = f.selector.handleSelectionRequest(peerRequest, () => {});
    let grant;
    try {
        if (failureCode === EpochAppenderSelectionErrorCode.CONTEXT_CHANGED) {
            await f.clock.tickAsync(0);
            const context = { ...await f.state.getEpochAppenderSelectionContext(), targetEpoch: '7', parentHash: 'bb'.repeat(32) };
            f.state.getCurrentEpoch.resolves(6n);
            f.state.getEpochAppenderSelectionContext.resolves(context);
            grant = f.selector.handleSelectionRequest({ ...peerRequest, ...context, requestId: 'peer-next' }, () => {});
        } else {
            await f.clock.tickAsync(CONFIG.epochSignatureTimeout);
            grant = f.selector.handleSelectionRequest(peerRequest, () => {});
        }
        writer.resolve();
        await f.clock.tickAsync(0);
        const failure = await f.operations.appendSetEpoch.firstCall.returnValue.catch(error => error);
        t.is(failure?.code, failureCode);
        t.ok(cancel.calledOnceWithExactly(request.requestId), 'cancellation is queued while the reservation is held');
        t.is(f.selector.activeReservation.phase, EpochAppenderSelectionPhase.HELD);
    } finally {
        save.resolve();
    }
    t.is(await busy, false);
    t.is(await grant, true);
    t.is(await cancel.firstCall.returnValue, false, 'the peer grant won the race');
    t.absent(f.selector.activeReservation);
    t.absent(f.selector.getRecordedAppendOutcome(request.requestId));
    return f;
}

test('coordinated FSM retries when a queued peer grant releases the expired reservation before cancel', async t => {
    const f = await racePeerGrantWithCancel(t, EpochAppenderSelectionErrorCode.ELECTION_SUPERSEDED);
    await f.clock.tickAsync(CONFIG.epochBackoffDelay);
    t.ok(f.state.refresh.calledOnce, 'the failed attempt leaves the wait state and retries after backoff');
    t.is(f.operations.appendSetEpoch.callCount, 1, 'the new peer vote is respected');
    await f.clock.tickAsync(CONFIG.epochSignatureTimeout - CONFIG.epochBackoffDelay);
    t.is(f.writes.length, 1, 'the same round publishes once the peer vote expires');
    f.setOutcome(EpochAppendOutcome.EPOCH_ADVANCED);
    await f.state.emit(CustomEventType.EPOCH_CREATED, { epoch: uint64ToBuffer(6n) });
    t.ok(f.next.calledOnceWithExactly(CONFIG.epochInterval), 'the next round is scheduled once');
});

test('coordinated FSM reloads when a queued peer grant for the next epoch wins the race with cancel', async t => {
    const f = await racePeerGrantWithCancel(t, EpochAppenderSelectionErrorCode.CONTEXT_CHANGED);
    await f.clock.tickAsync(CONFIG.epochBackoffDelay);
    t.ok(f.next.calledOnceWithExactly(CONFIG.epochInterval), 'signed progress schedules a fresh round');
    t.is(f.operations.appendSetEpoch.callCount, 1, 'the obsolete payload is never retried');
    t.is(f.writes.length, 0);
});

test('coordinated FSM retries after election expiry and ignores a late append failure from the old term', async t => {
    const f = await setup(t);
    await f.createRound().run(f.next);
    await f.clock.tickAsync(0);
    t.is(f.writes.length, 1);
    await f.clock.tickAsync(CONFIG.epochSignatureTimeout);
    await f.clock.tickAsync(CONFIG.epochBackoffDelay);
    t.is(f.writes.length, 2, 'an expired selection permits a higher-term attempt without declaring the old append rejected');
    const current = f.selector.activeReservation.request.requestId;
    f.writes[0].reject(new Error('late failure from A'));
    await f.clock.tickAsync(1000);
    t.is(f.selector.activeReservation.request.requestId, current);
    t.is(f.writes.length, 2);
    t.is(f.next.callCount, 0);
});

test('coordinated FSM cancellation cannot let the next round bypass a pending publication', async t => {
    const f = await setup(t);
    const first = f.createRound();
    await first.run(f.next);
    await f.clock.tickAsync(0);
    await first.cancel();
    await f.createRound().run(f.next);
    t.is(f.writes.length, 1);
    t.is(f.selector.activeReservation.phase, EpochAppenderSelectionPhase.PUBLISHING);
    t.is(f.next.callCount, 1, 'new round reschedules while the node retains the reservation');
});

test('FSM cancellation while queued prevents a stale append from using the next selection', async t => {
    const f = await setup(t);
    const queue = Promise.withResolvers();
    let writes = 0;
    f.operations.appendSetEpoch.callsFake(async (_payload, authorizeEpochAppend) => {
        await queue.promise;
        await authorizeEpochAppend({ writerKey: f.state.writingKey.toString('hex'), from: 0 });
        writes++;
    });
    const round = f.createRound();
    await round.run(f.next);
    await f.clock.tickAsync(0);
    t.ok(f.operations.appendSetEpoch.calledOnce, 'the FSM owns the pending append operation');
    t.is(f.selector.activeReservation.phase, EpochAppenderSelectionPhase.HELD, 'selection is checked when the writer queue opens');

    await round.cancel();
    const nextRequest = await f.selector.createSelectionRequest(
        await f.state.getEpochAppenderSelectionContext(), b4a.from('next attempt')
    );
    queue.resolve();
    await f.clock.tickAsync(0);

    t.is(writes, 0, 'the old request cannot reach the writer');
    t.is(f.selector.activeReservation.request.requestId, nextRequest.requestId);
    t.is(f.selector.activeReservation.phase, EpochAppenderSelectionPhase.HELD, 'the new selection is untouched');
});

test('coordinated FSM does not accept speculative epoch events as finality', async t => {
    const f = await setup(t);
    await f.createRound().run(f.next);
    await f.clock.tickAsync(0);
    await f.state.emit(CustomEventType.EPOCH_CREATED, { epoch: uint64ToBuffer(6n), proposerAddress: 'peer' });
    t.is(f.next.callCount, 0);
    t.is(f.selector.activeReservation.phase, EpochAppenderSelectionPhase.PUBLISHING);
    f.state.getCurrentEpoch.resolves(6n);
    f.setOutcome(EpochAppendOutcome.EPOCH_ADVANCED);
    await f.clock.tickAsync(1000);
    t.is(f.next.callCount, 1);
    t.absent(f.selector.activeReservation);
});

test('coordinated FSM permits the explicitly agreed two-member solo fallback after silence', async t => {
    const f = await setup(t, 2);
    const round = f.createRound();
    const running = round.run(f.next);
    await f.clock.tickAsync(CONFIG.epochSignatureTimeout);
    t.is(f.writes.length, 1);
    t.is(f.selector.activeReservation.solo, true);
    await round.cancel();
    await running;
});

test('coordinated FSM never falls back to a solo append with three members', async t => {
    const f = await setup(t, 3);
    const round = f.createRound();
    const running = round.run(f.next);
    await f.clock.tickAsync(CONFIG.epochSignatureTimeout);
    t.is(f.writes.length, 0);
    t.is(f.operations.appendSetEpoch.callCount, 0);
    await f.clock.tickAsync(CONFIG.epochBackoffDelay);
    t.is(f.writes.length, 0);
    await round.cancel();
    await f.clock.tickAsync(0);
    await running;
});

test('an initialized round cannot append without its selector', async t => {
    const operations = makeOperations();
    const round = new EpochCoordinationRound({
        state: makeState(), operations,
        config: CONFIG,
        wallet: {}, manager: {}, logger: {}, intervalMs: 1000,
    });
    t.teardown(() => round.cancel());
    await t.exception(() => round.run(() => {}));
    t.is(operations.appendSetEpoch.callCount, 0);
});

test('the selector monitor confirms a publication after its FSM round is cancelled', async t => {
    const f = await setup(t, 1, true);
    const round = f.createRound();
    await round.run(f.next);
    await f.clock.tickAsync(0);
    const requestId = f.selector.activeReservation.request.requestId;
    await round.cancel();
    f.readOutcome.resetHistory();

    f.setOutcome(EpochAppendOutcome.EPOCH_ADVANCED);
    await f.clock.tickAsync(100);

    t.is(f.readOutcome.callCount, 1, 'the selector observes completion without the round timer');
    t.alike(f.selector.getRecordedAppendOutcome(requestId), { status: EpochAppendOutcome.EPOCH_ADVANCED });
    t.absent(f.selector.activeReservation);
    t.is(f.operations.appendSetEpoch.callCount, 1);
    t.is(f.next.callCount, 0, 'a cancelled round does not schedule another round');
});

test('a confirmed epoch finishes once and the next round loads fresh signed context', async t => {
    const f = await setup(t);
    await f.createRound().run(f.next);
    await f.clock.tickAsync(0);
    t.is(f.writes.length, 1);
    t.is(f.next.callCount, 0, 'local submission does not finish the round');

    f.state.getCurrentEpoch.resolves(6n);
    f.setOutcome(EpochAppendOutcome.EPOCH_ADVANCED);
    await f.clock.tickAsync(1000);
    t.ok(f.next.calledOnceWithExactly(CONFIG.epochInterval));
    t.is(f.state.listenerCount(CustomEventType.EPOCH_CREATED), 0);
    t.is(f.state.listenerCount(CustomEventType.EPOCH_PROPOSAL_VALIDATION_SUCCESS), 0);

    f.readOutcome.resetHistory();
    await f.state.emit(CustomEventType.EPOCH_CREATED, { epoch: uint64ToBuffer(6n) });
    await f.clock.tickAsync(CONFIG.epochAppendTimeout + CONFIG.epochBackoffDelay);
    t.is(f.readOutcome.callCount, 0, 'the finished round no longer polls the publication');
    t.is(f.writes.length, 1, 'the finished round does not retry');
    t.is(f.next.callCount, 1, 'repeated progress does not schedule another round');

    const parentHash = b4a.alloc(32, 0xbb);
    const snapshot = await f.state.getEpochAppenderSelectionContext();
    f.state.getEpochAppenderSelectionContext.resolves({
        ...snapshot, targetEpoch: '7', parentHash: parentHash.toString('hex'), configHash: '0e'.repeat(32),
    });
    f.state.getEpoch.resolves(parentHash);
    f.state.getSignedConsensusConfig.resolves({
        schemaVersion: 1, configData: { difficulty: 200, discriminantBitSize: 1024 },
    });
    f.operations.calculateVDF.resolves({
        solution: b4a.alloc(516, 0xff), difficulty: 200, discriminantSizeBits: 1024,
    });
    f.setOutcome(EpochAppendOutcome.UNKNOWN);
    await f.createRound().run(f.next);
    await f.clock.tickAsync(0);

    t.is(f.writes.length, 2);
    t.alike(f.operations.calculateVDF.secondCall.args.slice(1), [200, 1024]);
    t.is(f.operations.createProofProposal.secondCall.args[0], 6n);
    t.alike(f.operations.createProofProposal.secondCall.args[1], parentHash);
    const request = f.selector.activeReservation.request;
    t.is(request.targetEpoch, '7');
    t.is(request.parentHash, parentHash.toString('hex'));

    f.writes[0].reject(new Error('late failure from the finished round'));
    await f.clock.tickAsync(0);
    t.is(f.selector.activeReservation.request.requestId, request.requestId);
    t.is(f.writes.length, 2);
    t.is(f.next.callCount, 1);
    t.is(f.logger.error.callCount, 0);
});

test('coordinated FSM retries after selection expiry despite repeated ledger read failures', async t => {
    const f = await setup(t);
    await f.createRound().run(f.next);
    await f.clock.tickAsync(0);
    const previous = f.selector.activeReservation.request;
    f.readOutcome.rejects(new Error('BLOCK_NOT_AVAILABLE'));

    await f.clock.tickAsync(CONFIG.epochSignatureTimeout - 1);
    t.is(f.writes.length, 1, 'read failures alone do not permit another append');
    t.is(f.selector.activeReservation.request.requestId, previous.requestId);
    await f.clock.tickAsync(1 + CONFIG.epochBackoffDelay);

    t.is(f.writes.length, 2, 'the real FSM starts a new attempt after expiry and backoff');
    t.alike(f.selector.getRecordedAppendOutcome(previous.requestId), { status: EpochAppendOutcome.SELECTION_EXPIRED });
    const current = f.selector.activeReservation.request;
    t.is(current.logicalCounter, previous.logicalCounter + 1n);
    f.writes[0].reject(new Error('late append failure'));
    await f.clock.tickAsync(0);
    t.is(f.selector.activeReservation.request.requestId, current.requestId);
    t.is(f.writes.length, 2, 'the old append callback cannot interrupt the new attempt');
    t.is(f.next.callCount, 0);
});

test('the selector monitor expires an unreadable publication after its FSM round is cancelled', async t => {
    const f = await setup(t, 1, true);
    const round = f.createRound();
    await round.run(f.next);
    await f.clock.tickAsync(0);
    const request = f.selector.activeReservation.request;
    await round.cancel();
    f.readOutcome.rejects(new Error('BLOCK_NOT_AVAILABLE'));

    await f.clock.tickAsync(CONFIG.epochSignatureTimeout);

    t.absent(f.selector.activeReservation);
    t.alike(f.selector.getRecordedAppendOutcome(request.requestId), { status: EpochAppendOutcome.SELECTION_EXPIRED });
    t.is(f.writes.length, 1, 'the monitor never submits another append');
    t.is(f.next.callCount, 0, 'the cancelled round stays cancelled');
});
