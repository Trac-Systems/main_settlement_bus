import test from '../../../helpers/registerTest.js';
import sinon from 'sinon';
import {solveWesolowski} from '@tracsystems/trac-vdf';
import {VDFVerifier} from '../../../../src/core/consensus/services/VDFVerifier.js';
import {keepBareAliveForVdf, trackVdfProcesses} from '../../../helpers/vdf.js';

const fixture = new URL('../../../fixtures/vdf-verifier-process.js', import.meta.url);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function createVerifier(t, options) {
    const verifier = new VDFVerifier(options);
    t.teardown(() => verifier.close());
    return verifier;
}

function request(verifier, mode) {
    return verifier.verify(Buffer.from(mode), 100, Buffer.alloc(260), 1024);
}

if (typeof globalThis.Bare === 'undefined') {
    test('VDFVerifier handles a Node spawn error without a pid or stdout', async t => {
        const {ChildProcess} = await import('node:child_process');
        const spawn = sinon.stub(ChildProcess.prototype, 'spawn').callsFake(function () {
            process.nextTick(() => this.emit('error', new Error('EMFILE')));
        });
        t.teardown(() => spawn.restore(), {force: true});
        await t.exception(request(createVerifier(t), 'valid'), /EMFILE/);
        t.is(spawn.callCount, 3);
    });
}

test('VDFVerifier keeps timers running and retries identical bytes after a process dies', async t => {
    keepBareAliveForVdf(t);
    const challenge = Buffer.alloc(32, 7);
    const proof = await solveWesolowski(challenge, 100, 1024);
    const children = await trackVdfProcesses(t);
    const verifier = createVerifier(t);
    const original = Buffer.from(proof);
    const valid = verifier.verify(challenge, 100, proof, 1024);
    proof.fill(0);
    while (!children().length) await delay(1);
    children()[0].kill('SIGKILL');
    let ticks = 0;
    const interval = setInterval(() => ticks++, 5);
    try {
        t.is(await valid, true, 'the second process verified the original bytes');
    } finally {
        clearInterval(interval);
    }
    t.ok(ticks > 0, 'timer fired while verification was pending');
    t.is(children().length, 2);
    t.is(await verifier.verify(challenge, 101, original, 1024), false, 'a completed invalid verdict is returned');
    t.is(children().length, 3, 'a false verdict is never retried');
    t.ok(children().every(child => child.stdout.destroyed));
});

test('VDFVerifier rejects failed or malformed attempts and keeps its queue usable', async t => {
    const children = await trackVdfProcesses(t);
    const verifier = createVerifier(t, {workerUrl: fixture});
    for (const mode of ['crash', 'failed-after-reply', 'failed-after-true', 'empty', 'partial', 'malformed', 'multiple']) {
        const before = children().length;
        await t.exception(request(verifier, mode), /VDF verifier/);
        t.is(children().length - before, 3, mode + ' exhausted three distinct attempts');
    }
    t.is(await request(verifier, 'valid'), true);
    t.ok(children().every(child => child.stdout.destroyed));
});

test('VDFVerifier waits for a clean exit and continues queued work after a timeout', async t => {
    const children = await trackVdfProcesses(t);
    const verifier = createVerifier(t, {workerUrl: fixture, timeoutMs: 1000, limit: 2});
    const first = request(verifier, 'hang-after-reply');
    const next = request(verifier, 'valid');
    await t.exception(request(verifier, 'valid'), /queue full/);
    await t.exception(first, /timed out/);
    t.is(await next, true, 'the queued request runs after all attempts time out');
    t.is(children().length, 4);
    t.ok(children().slice(0, 3).every(child => child.signalCode && child.stdout.destroyed));
    t.is(await request(verifier, 'valid'), true, 'released capacity is available again');
});

test('VDFVerifier reaps stalled children and releases queued work on close', async t => {
    const children = await trackVdfProcesses(t);
    const verifier = createVerifier(t, {workerUrl: fixture, timeoutMs: 200});
    await t.exception(request(verifier, 'hang'), /timed out/);
    t.is(children().length, 3);
    t.ok(children().every(child => child.signalCode && child.stdout.destroyed));
    const active = createVerifier(t, {workerUrl: fixture, limit: 2});
    const results = Promise.allSettled([request(active, 'hang'), request(active, 'valid')]);
    await t.exception(request(active, 'valid'), /queue full/);
    while (children().length < 4) await delay(1);
    const independent = createVerifier(t, {workerUrl: fixture});
    t.is(await request(independent, 'valid'), true, 'another queue can progress during a stall');
    await active.close();
    for (const result of await results) {
        t.is(result.status, 'rejected');
        t.ok(result.reason.message.includes('closed'));
    }
    await t.exception(request(active, 'valid'), /closed/);
    t.is(children().length, 5, 'no more spawns after close');
    t.ok(children().every(child => child.stdout.destroyed));
});
