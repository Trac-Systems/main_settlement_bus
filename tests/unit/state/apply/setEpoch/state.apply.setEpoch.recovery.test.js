import test from '../../../../helpers/registerTest.js';
import sinon from 'sinon';
import { VDF_INTERRUPTED } from '../../../../../src/core/consensus/services/VDFVerifier.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { trackVdfProcesses } from '../../../../helpers/vdf.js';
import {
    appendAndUpdate, buildSetEpochPayload, computeRealVdfSolution, decodeSetEpochPayload, getCurrentEpoch,
    setupSetEpochScenario, VDF_DIFFICULTY, VDF_DISCRIMINANT_SIZE
} from './setEpochScenarioHelpers.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(condition) {
    const until = Date.now() + 20000;
    while (!await condition()) {
        if (Date.now() > until) throw new Error('Timed out waiting for epoch recovery');
        await delay(10);
    }
}

test('SET_EPOCH retries a killed verifier without blocking timers or interrupting apply', async t => {
    const context = await setupSetEpochScenario(t);
    const writer = context.adminBootstrap.base;
    const payload = await buildSetEpochPayload(context);
    const children = await trackVdfProcesses(t);
    const interrupted = sinon.spy();
    writer.on('interrupt', interrupted);
    const applying = appendAndUpdate(writer, payload);
    await waitFor(() => children().length > 0);
    children()[0].kill('SIGKILL');
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
        await applying;
    } finally {
        clearInterval(timer);
        writer.off('interrupt', interrupted);
    }
    t.ok(ticks > 0, 'event loop remains responsive while apply waits');
    t.is(children().length, 2, 'one replacement process');
    t.absent(interrupted.called);
    t.is(await getCurrentEpoch(writer), 1n);
});

test('SET_EPOCH can commit while the proposal verification queue is full', async t => {
    const context = await setupSetEpochScenario(t);
    const { state, base } = context.adminBootstrap;
    const payload = await buildSetEpochPayload(context);
    const challenge = Buffer.alloc(32, 7);
    const proof = await computeRealVdfSolution(challenge);
    const propose = () => state.verifyProposalVdf(challenge, VDF_DIFFICULTY, proof, VDF_DISCRIMINANT_SIZE);
    const proposals = Promise.allSettled(Array.from({ length: 32 }, propose));
    try {
        await t.exception(propose(), /queue full/);
        await appendAndUpdate(base, payload);
        t.is(await getCurrentEpoch(base), 1n);
    } finally {
        await state.closeVdfVerifiers();
    }
    const results = await proposals;
    t.ok(results.some(result => result.status === 'rejected'), 'apply finished with proposals still pending');
    t.ok(results.every(result => result.status === 'fulfilled' ? result.value === true : /closed/.test(result.reason.message)));
    await t.exception(propose(), /closed/);
    await t.exception(state._vdfVerifier.verify(challenge, VDF_DIFFICULTY, proof, VDF_DISCRIMINANT_SIZE), /closed/);
});

test('SET_EPOCH rejects only an explicit false verdict and interrupts on a missing verdict', async t => {
    const context = await setupSetEpochScenario(t);
    const { state, base } = context.adminBootstrap;
    const operation = decodeSetEpochPayload(await buildSetEpochPayload(context));
    const verify = sinon.stub(state._vdfVerifier, 'verify');
    const interrupted = new Error('Apply interrupted');
    const interrupt = sinon.stub().throws(interrupted);
    const batch = base.view.batch();
    const apply = () => state._handleApplySetEpochOperation(operation, base.view, { system: base.system, interrupt }, null, batch);
    try {
        verify.resolves(false);
        t.alike(await apply(), { status: Status.FAILURE, changes: [], reason: 'VDF proof is invalid.' });
        t.absent(interrupt.called);

        for (const result of [null, undefined, 'true', 'false', 0, 1]) {
            verify.resolves(result);
            t.is(await apply().catch(error => error), interrupted, `missing verdict (${result}) interrupts apply`);
            t.ok(interrupt.calledOnceWithExactly(VDF_INTERRUPTED));
            interrupt.resetHistory();
        }
        verify.throws(new Error('Verifier unavailable'));
        t.is(await apply().catch(error => error), interrupted, 'a synchronous throw also interrupts apply');
        t.ok(interrupt.calledOnceWithExactly(VDF_INTERRUPTED));
    } finally {
        verify.restore();
        await batch.close();
    }
});
