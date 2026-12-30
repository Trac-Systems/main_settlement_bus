import test from 'brittle';
import sinon from 'sinon';
import b4a from 'b4a';
import { EpochAppenderVoteStatus } from '../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionState.js';
import { EPOCH_STATES, EpochStateMachine } from '../../../../src/core/consensus/services/EpochStateMachine.js';
import { CustomEventType } from '../../../../src/utils/constants.js';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';
import { assertSignedEpoch } from '../helpers/epochAssertions.js';

test('the indexer waits for a majority after a higher-term refusal and appends in the same round', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 3 });
    const [candidate, ahead, voter] = network.nodes;

    // Two withdrawn local attempts leave this peer with a real saved vote in term two.
    const context = await ahead.state.getEpochAppenderSelectionContext();
    for (let i = 0; i < 2; i++) {
        const request = await ahead.appenderSelector.createSelectionRequest(context, b4a.from('previous attempt'));
        await ahead.appenderSelector.cancel(request.requestId);
    }

    // Deliver the signed refusal before the remaining voter can grant the request.
    const grant = network.deferred();
    const handle = voter.appenderSelector.handleSelectionRequest.bind(voter.appenderSelector);
    voter.appenderSelector.handleSelectionRequest = async (...args) => {
        await grant.promise;
        return handle(...args);
    };
    const entered = sinon.spy(EpochStateMachine.prototype, 'enter');
    t.teardown(() => entered.restore());
    const replies = sinon.spy(candidate.appenderSelector, 'handleSelectionReply');
    const elections = sinon.spy(candidate.appenderSelector, 'createSelectionRequest');
    const writes = sinon.spy(candidate.state, 'appendEpoch');
    const round = network.startRound();
    await waitFor('first appender vote', () => replies.called);
    const refusal = replies.firstCall.args[0];
    t.is(refusal.voteStatus, EpochAppenderVoteStatus.STALE);
    t.ok(refusal.vote.logicalCounter > refusal.logicalCounter);
    t.is(await replies.firstCall.returnValue, false);
    const machine = entered.firstCall.thisValue;
    t.is(machine.state, EPOCH_STATES.WAIT_FOR_APPEND_REPLIES);
    t.is(candidate.appenderSelector.activeReservation?.request.requestId, refusal.requestId);
    t.is(writes.callCount, 0, 'the local vote alone cannot authorize an append');

    const states = [];
    machine.on('*', ({ next }) => states.push(next));
    grant.resolve();
    await assertSignedEpoch(t, network);
    await waitFor('the indexer to finish the round', () => round.completed);
    t.alike(states, [
        EPOCH_STATES.REFRESH_SIGNED_STATE_BEFORE_APPEND,
        EPOCH_STATES.APPEND_SET_EPOCH,
        EPOCH_STATES.WAIT_FOR_APPEND_OUTCOME,
        EPOCH_STATES.RELOAD_SIGNED_CONTEXT,
    ]);
    t.is(elections.callCount, 1, 'the original election reached quorum');
    t.is(writes.callCount, 1);
});

test('two of three indexers keep committing epochs while the third is offline and then reconnects', async t => {
    const network = await createConsensusNetwork(t, {
        indexerCount: 3,
        timings: { epochSignatureTimeout: 10_000, epochBackoffDelay: 100, indexerPendingRequestTimeout: 5_000 },
    });
    const offline = network.nodes[2];
    const online = network.nodes.filter(node => node !== offline);
    for (const node of online) await network.disconnect(offline, node);
    const writes = sinon.spy(network.proposer.state, 'appendEpoch');
    for (let epoch = 1n; epoch <= 3n; epoch++) {
        const round = network.startRound();
        await network.waitForReplication(`epoch ${epoch} signed without the offline indexer`, async () =>
            (await Promise.all(online.map(node => node.state.getCurrentEpoch()))).every(current => current === epoch), online
        );
        await waitFor('quorum round completion', () => round.completed);
        t.is(await offline.state.getCurrentEpoch(), 0n, 'the offline node did not participate');
    }
    t.is(writes.callCount, 3, 'one append per epoch, without waiting for every indexer');
    for (const node of online) await network.reconnect(offline, node);
    await assertSignedEpoch(t, network, { epoch: 3n });
});

async function disconnectElectedAppender(t, nodeCount) {
    const network = await createConsensusNetwork(t, {
        indexerCount: 3, nodeCount,
        timings: {
            epochSignatureTimeout: 10_000, epochBackoffDelay: 100,
            indexerPendingRequestTimeout: 5_000, epochRemoteProposalTimeout: 100,
        },
    });
    const first = network.proposer;
    const online = network.nodes.filter(node => node !== first);
    const contenders = network.nodes.slice(0, 3);
    await Promise.all(contenders.slice(1).map(node => network.openOperations(node)));
    let appendEntered = false;
    const gate = network.deferred();
    let appendFinished = false;
    const original = first.state.appendEpoch.bind(first.state);
    first.state.appendEpoch = async (payload, before) => {
        const result = await original(payload, async location => {
            await before(location);
            appendEntered = true;
            await gate.promise;
        });
        appendFinished = true;
        return result;
    };
    const writes = contenders.map(node => sinon.spy(node.state, 'appendEpoch'));
    const oldRound = network.startRound(first);
    await waitFor('the first appender to reach the authorized append', () => appendEntered);
    for (const node of online) await network.disconnect(first, node);

    async function commitReplacement() {
        await oldRound.round.cancel();
        const successors = contenders.slice(1).map(node => network.startRound(node));
        await network.waitForReplication('successor commits without the old appender', async () =>
            (await Promise.all(online.map(node => node.state.getCurrentEpoch()))).every(epoch => epoch === 1n), online
        );
        await waitFor('successor rounds finish', () => successors.every(round => round.completed));
        t.is(writes[1].callCount + writes[2].callCount, 1, 'the remaining majority elects one successor');
        return contenders[writes[1].called ? 1 : 2];
    }

    return { network, first, online, writes, gate, finished: () => appendFinished, commitReplacement };
}

test('a disconnected elected appender is replaced and its late write cannot replace the committed epoch', async t => {
    const { network, first, online, writes, gate, finished, commitReplacement } = await disconnectElectedAppender(t, 5);
    const successor = await commitReplacement();
    const committed = await successor.state.getEpoch(1n);

    for (const node of online) await network.reconnect(first, node);
    await waitFor('returning appender observes the new signed epoch', async () => (await first.state.getCurrentEpoch()) === 1n);
    gate.resolve();
    await waitFor('the returning appender to finish its late append', finished);
    await assertSignedEpoch(t, network);
    t.alike(await first.state.getEpoch(1n), committed, 'the previously authorized late append cannot replace the epoch');
    t.is(writes.reduce((sum, spy) => sum + spy.callCount, 0), 2, 'only the old in-flight append and its replacement were submitted');
});

for (const fastForward of [false, true]) {
    test(`replacing an unsigned epoch during ${fastForward ? 'fast-forward' : 'replay'} publishes the signed proposer once`, async t => {
        const { network, first, online, gate, finished, commitReplacement } = await disconnectElectedAppender(t, 3);
        const { state } = first;
        const { base } = state;
        const genesis = await state.getEpoch(0n);
        const events = [];
        state.on(CustomEventType.EPOCH_CREATED, ({ epoch, proposerAddress }) => {
            events.push([epoch.readBigUInt64BE(), proposerAddress]);
        });
        gate.resolve();
        await waitFor('local unsigned epoch', async () => finished() && await state.getCurrentEpochUnsigned() === 1n);
        t.is(await state.getCurrentEpoch(), 0n);
        const pending = await state.getTxvWindow();
        t.alike(pending.previous, genesis);
        t.alike(await state.getCurrentTxv(), genesis, 'signers never receive the unconfirmed proposal hash');
        t.alike(events, []);
        const successor = await commitReplacement();
        const forwarded = sinon.spy();
        base.on('fast-forward', forwarded);
        if (fastForward) {
            const target = successor.state.base.signedLength + base.fastForwardMinimum;
            for (let i = 0; i < base.fastForwardMinimum; i++) await successor.state.append(null);
            await network.waitForReplication('signed fast-forward target', () => successor.state.base.signedLength >= target, online);
            base.pause();
        } else {
            base.fastForwardEnabled = false;
        }
        try {
            for (const node of online) await network.reconnect(first, node);
            if (fastForward) await waitFor('fast-forward checkpoint', () => base.fastForwardTo);
        } finally {
            if (fastForward) base.resume();
        }
        await assertSignedEpoch(t, network);
        const committed = await state.getEpoch(1n);
        t.absent(b4a.equals(committed, pending.current), 'the replacement has a different proof hash');
        t.alike(await state.getCurrentTxv(), committed);
        t.alike(await state.getTxvWindow(), { current: committed, previous: genesis });
        t.is(forwarded.called, fastForward);
        await waitFor('signed epoch notification', () => events.length > 0);
        await state.handleViewUpdate();
        t.alike(events, [[1n, successor.wallet.address]], 'only the signed epoch is published, once');
    });
}

test('two-member fallback submits locally after silence and finalizes when Autobase regains its quorum', async t => {
    const network = await createConsensusNetwork(t, {
        indexerCount: 2,
        timings: { epochSignatureTimeout: 10_000, epochBackoffDelay: 100, indexerPendingRequestTimeout: 5_000 },
    });
    const offline = network.nodes[1];
    const online = network.nodes.filter(node => node !== offline);
    for (const node of online) await network.disconnect(offline, node);
    let submitted = false;
    const original = network.proposer.state.appendEpoch.bind(network.proposer.state);
    network.proposer.state.appendEpoch = async (...args) => {
        const result = await original(...args);
        submitted = true;
        return result;
    };
    const round = network.startRound();
    await waitFor('solo local append after the unanswered election', () => submitted);
    t.is(network.proposer.appenderSelector.activeReservation.solo, true);
    t.is(await network.proposer.state.getCurrentEpoch(), 0n, 'the election fallback does not bypass Autobase signed finality');
    for (const node of online) await network.reconnect(offline, node);
    await assertSignedEpoch(t, network);
    await waitFor('fallback round finishes after signed replication', () => round.completed);
});

