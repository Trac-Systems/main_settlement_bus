import test from 'brittle';
import b4a from 'b4a';
import { MAX_PENDING_EVENTS, StateEventQueue } from '../../../src/core/state/StateEventQueue.js';

function enqueueRange(queue, from, to, batchSize = 10) {
    for (let start = from; start < to; start += batchSize) {
        const end = Math.min(start + batchSize, to);
        const events = Array.from({ length: end - start }, (_, i) => ({ type: 'role', args: [start + i] }));
        queue.enqueue(events, end, start);
    }
}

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

test('StateEventQueue warns once at 1536 and retains exactly 2048 events without overflow', async t => {
    const warnings = [];
    const queue = new StateEventQueue({ warn: message => warnings.push(message) });
    enqueueRange(queue, 0, 1535);
    t.is(warnings.length, 0);
    enqueueRange(queue, 1535, 1536);
    t.ok(warnings[0].includes('1536/2048'));
    enqueueRange(queue, 1536, 2048);
    t.is(warnings.length, 1);
    await queue.flush(2048, () => {}, ({ events, resync }) => {
        t.is(events.length, 2048);
        t.absent(resync);
        return [];
    });
    enqueueRange(queue, 2048, 3584);
    t.is(warnings.length, 2, 'crossing the threshold again starts another warning cycle');
});

test('StateEventQueue evicts whole batches and retries one signed refresh after overflow', async t => {
    const queue = new StateEventQueue({ warn: () => {} });
    enqueueRange(queue, 0, 2061);
    const published = [];
    const emit = (type, id) => published.push(id);
    await queue.flush(19, emit, () => t.fail('the evicted prefix is not fully signed'));
    await t.exception(() => queue.flush(20, emit, async ({ resync }) => {
        t.ok(resync);
        throw new Error('read failed');
    }), /read failed/);
    await queue.flush(25, emit, ({ events, resync, from, to }) => {
        t.alike([from, to, resync], [0, 20, true]);
        t.alike(events, []);
        return [];
    });
    await queue.flush(2061, emit, ({ events, resync }) => {
        t.absent(resync);
        return events;
    });
    t.alike(published, Array.from({ length: 2041 }, (_, i) => i + 20));
});

test('StateEventQueue preserves new events when the queue overflows during a signed read', async t => {
    const queue = new StateEventQueue({ warn: () => {} });
    enqueueRange(queue, 0, MAX_PENDING_EVENTS, 1);
    const published = [];
    const emit = (type, id) => published.push(id);
    await queue.flush(1, emit, async ({ events }) => {
        enqueueRange(queue, MAX_PENDING_EVENTS, MAX_PENDING_EVENTS + 2, 1);
        return events;
    });
    await queue.flush(MAX_PENDING_EVENTS + 2, emit, ({ events, from, resync }) => {
        t.ok(resync, 'the second evicted event was outside the first checkout');
        t.is(from, 1);
        t.is(events.length, MAX_PENDING_EVENTS);
        return events;
    });
    t.alike(published.slice(0, 3), [0, 2, 3]);
    t.is(published.at(-1), MAX_PENDING_EVENTS + 1);
});

test('StateEventQueue makes signed progress while new batches keep overflowing', async t => {
    const queue = new StateEventQueue({ warn: () => {} });
    const reads = [];
    const resolve = ({ from, to, resync }) => {
        reads.push([from, to, resync]);
        return [];
    };
    enqueueRange(queue, 0, 2050);
    await queue.flush(9, () => {}, resolve);
    enqueueRange(queue, 2050, 2060);
    await queue.flush(12, () => {}, resolve);
    enqueueRange(queue, 2060, 2070);
    await queue.flush(20, () => {}, resolve);
    await queue.flush(30, () => {}, resolve);
    t.alike(reads, [[0, 10, true], [10, 20, true], [20, 30, true]]);
});

test('StateEventQueue resets overflow on rollback or clear and carries it across fast-forward', async t => {
    const queue = new StateEventQueue({ warn: () => {} });
    for (const reset of ['rollback', 'clear', 'fast-forward']) {
        queue.clear();
        enqueueRange(queue, 0, MAX_PENDING_EVENTS + 1);
        if (reset === 'rollback') queue.enqueue([], 1, 0);
        if (reset === 'clear') queue.clear(1);
        if (reset === 'fast-forward') queue.fastForward(10);
        enqueueRange(queue, 10, 11);
        await queue.flush(11, () => {}, ({ events, resync }) => {
            t.is(resync, reset === 'fast-forward', reset);
            t.is(events.length, 1);
            return [];
        });
    }
});

test('StateEventQueue keeps independent copies of public keys and epoch buffers', async t => {
    const queue = new StateEventQueue();
    const pool = b4a.alloc(8192, 1);
    queue.enqueue([
        { type: 'role', args: [pool.subarray(0, 32)] },
        { type: 'epoch', args: [{ epoch: pool.subarray(32, 40), proposerAddress: 'proposer' }] },
    ], 2, 0);
    pool.fill(2);
    await queue.flush(2, () => {}, ({ events }) => {
        const key = events[0].args[0];
        const { epoch, proposerAddress } = events[1].args[0];
        t.alike(key, b4a.alloc(32, 1));
        t.alike(epoch, b4a.alloc(8, 1));
        t.is(proposerAddress, 'proposer');
        t.is(key.buffer.byteLength, 32);
        t.is(epoch.buffer.byteLength, 8);
        return [];
    });
});
