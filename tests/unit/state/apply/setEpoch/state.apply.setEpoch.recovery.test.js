import test from '../../../../helpers/registerTest.js';
import sinon from 'sinon';
import { trackVdfProcesses } from '../../../../helpers/vdf.js';
import { appendAndUpdate, buildSetEpochPayload, getCurrentEpoch, setupSetEpochScenario } from './setEpochScenarioHelpers.js';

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
