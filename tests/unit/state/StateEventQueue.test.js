import test from 'brittle';
import { StateEventQueue } from '../../../src/core/state/StateEventQueue.js';

test('StateEventQueue waits for the required signed view length', async t => {
    const queue = new StateEventQueue();
    const published = [];

    queue.enqueue([{ type: 'config-changed' }], 10, 7);
    await queue.flush(9, (...event) => published.push(event), ({ events }) => events);

    t.alike(published, []);

    await queue.flush(10, (...event) => published.push(event), ({ events }) => events);

    t.alike(published, [['config-changed']]);
});

test('StateEventQueue preserves event order and arguments', async t => {
    const queue = new StateEventQueue();
    const published = [];

    queue.enqueue([
        { type: 'first', args: [1, 'value'] },
        { type: 'second', args: [2] },
    ], 5, 1);
    await queue.flush(5, (...event) => published.push(event), ({ events }) => events);

    t.alike(published, [
        ['first', 1, 'value'],
        ['second', 2],
    ]);
});

test('StateEventQueue reads only complete batches when the signed length falls inside a pending batch', async t => {
    const queue = new StateEventQueue();
    const published = [];
    const emit = (...args) => published.push(args);
    queue.enqueue([{ type: 'first' }], 5, 1);
    queue.enqueue([{ type: 'pending' }], 10, 7);

    await queue.flush(9, emit, ({ events, to }) => {
        t.is(to, 7, 'the last complete view ends before the pending batch');
        return events;
    });
    t.alike(published, [['first']]);

    await queue.flush(10, emit, ({ events, from, to }) => {
        t.alike([from, to], [7, 10], 'the next read covers the entire pending batch');
        return events;
    });
    t.alike(published, [['first'], ['pending']]);
});

test('StateEventQueue clears unpublished events', async t => {
    const queue = new StateEventQueue();
    const published = [];

    queue.enqueue([{ type: 'config-changed' }], 5, 1);
    queue.clear();
    await queue.flush(5, (...event) => published.push(event), ({ events }) => events);

    t.alike(published, []);
});

test('StateEventQueue forgets replaced batches even if their replacement has no events', async t => {
    const queue = new StateEventQueue();
    const published = [];
    const emit = type => published.push(type);
    queue.enqueue([{ type: 'kept' }], 5, 1);
    queue.enqueue([{ type: 'old' }], 8, 5);
    queue.enqueue([{ type: 'removed' }], 10, 8);
    queue.enqueue([{ type: 'replacement' }], 8, 5);
    queue.enqueue([{ type: 'reverted' }], 10, 8);
    queue.enqueue([], 11, 8);
    await queue.flush(11, emit, ({ events }) => events);
    queue.enqueue([{ type: 'replacement' }], 8, 5);
    await queue.flush(12, emit, ({ events }) => events);
    t.alike(published, ['kept', 'replacement']);
});

test('StateEventQueue retries a failed checkout and serializes overlapping signed updates', async t => {
    const queue = new StateEventQueue();
    const published = [];
    const emit = type => published.push(type);
    queue.enqueue([{ type: 'first' }], 5, 1);
    await t.exception(() => queue.flush(5, emit, async () => { throw new Error('incomplete checkout'); }), /incomplete checkout/);
    t.alike(published, []);

    const reads = [];
    const resolve = async ({ events, from, to }) => {
        reads.push([from, to]);
        if (to === 5) {
            queue.enqueue([{ type: 'second' }], 9, 5);
            queue.flush(5, emit, resolve);
            queue.flush(9, emit, resolve);
        }
        return events;
    };
    await queue.flush(5, emit, resolve);
    t.alike(published, ['first', 'second']);
    t.alike(reads, [[0, 5], [5, 9]]);
});

test('StateEventQueue invalidates an in-flight checkout on fast-forward or close', async t => {
    const queue = new StateEventQueue();
    const published = [];
    const emit = type => published.push(type);
    queue.clear(4);
    queue.enqueue([{ type: 'old' }], 5, 4);
    await queue.flush(5, emit, async ({ events }) => {
        queue.fastForward(9);
        queue.flush(9, emit, ({ events: pending, from, to, fastForward }) => {
            t.alike(pending, []);
            t.alike([from, to, fastForward], [4, 9, true]);
            return [{ type: 'latest' }];
        });
        return events;
    });
    queue.enqueue([{ type: 'closed' }], 11, 9);
    await queue.flush(11, emit, async ({ events }) => {
        queue.clear();
        return events;
    });
    t.alike(published, ['latest']);
});
