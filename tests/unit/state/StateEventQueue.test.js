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

test('StateEventQueue clears unpublished events', async t => {
    const queue = new StateEventQueue();
    const published = [];

    queue.enqueue([{ type: 'config-changed' }], 5, 1);
    queue.clear();
    await queue.flush(5, (...event) => published.push(event), ({ events }) => events);

    t.alike(published, []);
});
