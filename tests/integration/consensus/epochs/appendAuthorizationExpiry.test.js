import test from 'brittle';
import sinon from 'sinon';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';
import { assertSignedEpoch } from '../helpers/epochAssertions.js';
import { EpochAppenderSelectionErrorCode } from '../../../../src/core/consensus/epochAppenderSelection/EpochAppenderSelectionError.js';
import { EpochAppenderSelectionPhase, EpochAppendOutcome } from '../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionState.js';
import { EPOCH_APPENDER_SELECTION_STATE_KEY, loadSelectionState } from '../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionStorage.js';

test('an election expiring during the publication save skips the stale append and retries in the same round', async t => {
    const network = await createConsensusNetwork(t, {
        nodeCount: 3, indexerCount: 3,
        timings: { epochSignatureTimeout: 5000, epochBackoffDelay: 100 },
    });
    const { state, appenderSelector } = network.proposer;
    const { base } = state;
    const attempts = sinon.spy(state, 'appendEpoch');
    const writes = sinon.spy(base, 'append');
    // Replication also calls append(null) to acknowledge other writers.
    const payloads = () => writes.args.map(([payload]) => payload).filter(payload => payload != null);

    // Hold only the completion of the first real metadata write that records PUBLISHING.
    const save = base.setUserData.bind(base);
    let firstReservation;
    base.setUserData = async (key, value) => {
        await save(key, value);
        if (firstReservation || key !== EPOCH_APPENDER_SELECTION_STATE_KEY) return;
        const { active } = await loadSelectionState(base);
        if (active?.phase !== EpochAppenderSelectionPhase.PUBLISHING) return;
        firstReservation = active;
        await waitFor('first selection to expire', () => Date.now() >= active.expiresAt);
    };

    const round = network.startRound();
    await waitFor('saved publication marker', () => firstReservation);
    const failure = await attempts.firstCall.returnValue.catch(error => error);
    t.is(failure?.code, EpochAppenderSelectionErrorCode.ELECTION_SUPERSEDED, 'authorization failed after saving PUBLISHING');
    t.is(payloads().length, 0, 'the expired authorization never reached Autobase.append');

    const outcome = () => appenderSelector.getRecordedAppendOutcome(firstReservation.request.requestId);
    await waitFor('automatic resolution of the expired selection', outcome);
    t.is(outcome().status, EpochAppendOutcome.SELECTION_EXPIRED, 'the selector detected expiry without manual intervention');
    t.comment(`Observed SELECTION_EXPIRED ${Date.now() - firstReservation.expiresAt} ms after the deadline`);

    await assertSignedEpoch(t, network);
    await waitFor('original round to complete', () => round.completed);
    t.is(attempts.callCount, 2, 'the round retried once');
    t.alike(payloads(), [attempts.secondCall.args[0]], 'only the retry reached the writer');
    t.absent((await loadSelectionState(base)).active, 'no reservation remains in local storage');
});
