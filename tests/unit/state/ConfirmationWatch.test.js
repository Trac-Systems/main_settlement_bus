import { test } from 'brittle';
import b4a from 'b4a';
import { ConfirmationWatch } from '../../../src/core/state/ConfirmationWatch.js';

function fakeBase({ confirmed, total, isIndexer = false, onForce = null }) {
    const base = {
        isIndexer,
        closing: null,
        forced: 0,
        fastForwarding: false,
        view: { core: { signedLength: confirmed, length: total } },
        isFastForwarding() { return this.fastForwarding },
        async forceFastForward() {
            this.forced++;
            if (onForce) onForce(this);
        }
    };
    return base;
}

function clock(start = 1_000_000) {
    const c = { t: start, now: () => c.t };
    return c;
}

const quiet = () => {};

test('ConfirmationWatch forces one fast-forward when the confirmed length is stuck behind local entries', async t => {
    // The Oct 31 shape: confirmed 964718, local 964869, nothing confirms any more.
    const base = fakeBase({
        confirmed: 964718,
        total: 964869,
        onForce: b => { b.view.core.signedLength = 964857; b.view.core.length = 964857; }
    });
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet });

    t.is(await watch.check(), false, 'first sight only starts the clock');
    c.t += 119_000;
    t.is(await watch.check(), false, 'not yet');
    c.t += 1_000;
    t.is(await watch.check(), true, 'forced after the timeout');
    t.is(base.forced, 1);
    t.is(base.view.core.signedLength, 964857, 'caught up');

    c.t += 600_000;
    t.is(await watch.check(), false, 'nothing waiting after the catch-up');
    t.is(base.forced, 1);
});

test('ConfirmationWatch leaves a node alone while confirmations move', async t => {
    const base = fakeBase({ confirmed: 100, total: 110 });
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet });
    for (let i = 0; i < 20; i++) {
        await watch.check();
        c.t += 60_000;
        base.view.core.signedLength += 1;
        base.view.core.length += 1;
    }
    t.is(base.forced, 0);
});

test('ConfirmationWatch leaves a quiet, caught-up node alone', async t => {
    const base = fakeBase({ confirmed: 500, total: 500 });
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet });
    for (let i = 0; i < 10; i++) {
        await watch.check();
        c.t += 300_000;
    }
    t.is(base.forced, 0);
});

test('ConfirmationWatch never fast-forwards an indexer without an ACK queue', async t => {
    const base = fakeBase({ confirmed: 100, total: 200, isIndexer: true });
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 1_000, now: c.now, log: quiet });
    for (let i = 0; i < 5; i++) {
        await watch.check();
        c.t += 10_000;
    }
    t.is(base.forced, 0);
});

function stalledIndexer() {
    const base = fakeBase({ confirmed: 10, total: 15, isIndexer: true });
    base.writable = true;
    base.core = { length: 42 };
    base.local = { key: b4a.alloc(32, 1) };
    base.system = { pendingIndexers: [], indexers: [base.local] };
    base.heads = () => [];
    base.entries = [];
    base.append = async value => { base.entries.push(value); };
    const c = clock();
    const writeQueue = { add: task => task() };
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet, writeQueue });
    return { base, c, watch, writeQueue };
}

test('Idle ACKs follow the last indexer and allow another indexer to take over', async t => {
    const peers = [stalledIndexer(), stalledIndexer(), stalledIndexer()];
    const indexers = peers.map((_, i) => ({ key: b4a.alloc(32, i + 1) }));
    for (const [i, { base, watch }] of peers.entries()) {
        base.local = indexers[i];
        base.system.indexers = indexers;
        base.heads = () => [indexers[1]];
        await watch.check();
    }
    const tick = ms => Promise.all(peers.map(({ c, watch }) => {
        c.t += ms;
        return watch.check();
    }));
    t.alike(await tick(10_000), [false, false, true]);
    t.alike(await tick(5_000), [true, false, false]);
    for (const { base } of peers) base.core.length++;
    t.alike(await tick(5_000), [false, false, false]);
});

test('An idle indexer sends only bounded ACKs while the same view waits for signatures', async t => {
    const { base, c, watch } = stalledIndexer();
    await watch.check();
    c.t += 10_000;
    base.core.length++;
    t.absent(await watch.check(), 'ordinary system progress restarts the clock');
    c.t += 9_999;
    t.absent(await watch.check());
    c.t++;
    t.ok(await watch.check());
    for (let i = 0; i < 6; i++) {
        c.t += 10_000;
        await watch.check();
    }
    t.alike(base.entries, [null, null, null]);
    t.is(base.forced, 0);

    base.view.core.signedLength = 15;
    await watch.check();
    c.t += 60_000;
    t.absent(await watch.check(), 'no ACK on a settled network');
    base.view.core.length++;
    t.absent(await watch.check());
    c.t += 10_000;
    t.ok(await watch.check(), 'a new signed position gets its own limit');
});

test('An extra ACK rechecks indexer status and progress inside the write queue', async t => {
    for (const change of [
        base => { base.isIndexer = false; },
        base => { base.writable = false; },
        base => { base.paused = true; },
        base => { base.fastForwarding = true; },
        base => { base.closing = true; },
        base => { base.system.pendingIndexers.push({}); },
        base => { base.core.length++; },
        base => { base.view.core.signedLength++; },
        base => { base.view.core.length = base.view.core.signedLength; },
        (_, watch) => watch.stop()
    ]) {
        const { base, watch, c, writeQueue } = stalledIndexer();
        await watch.check();
        c.t += 10_000;
        writeQueue.add = async task => {
            t.absent(await watch.check(), 'concurrent checks cannot enqueue another ACK');
            change(base, watch);
            return task();
        };
        t.absent(await watch.check());
        t.is(base.entries.length, 0);
    }
});

test('A failed indexer ACK is retried only after the next idle interval', async t => {
    const { base, watch, c } = stalledIndexer();
    const append = base.append;
    base.append = async () => { throw new Error('append failed'); };
    await watch.check();
    c.t += 10_000;
    t.absent(await watch.check());
    base.append = append;
    t.absent(await watch.check());
    c.t += 10_000;
    t.ok(await watch.check());
    t.alike(base.entries, [null]);
});

test('ConfirmationWatch waits while Autobase is fast-forwarding and restarts its clock', async t => {
    const base = fakeBase({ confirmed: 100, total: 200 });
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet });
    await watch.check();
    c.t += 100_000;
    base.fastForwarding = true;
    t.is(await watch.check(), false);
    base.fastForwarding = false;
    c.t += 60_000;
    t.is(await watch.check(), false, 'clock restarted after the fast-forward');
    c.t += 120_000;
    t.is(await watch.check(), true);
    t.is(base.forced, 1);
});

test('ConfirmationWatch retries only after another full timeout and survives a failed fast-forward', async t => {
    const base = fakeBase({ confirmed: 100, total: 200 });
    base.forceFastForward = async function () { this.forced++; throw new Error('no peers') };
    const c = clock();
    const watch = new ConfirmationWatch(base, { timeout: 120_000, now: c.now, log: quiet });
    await watch.check();
    c.t += 120_000;
    t.is(await watch.check(), true);
    c.t += 60_000;
    t.is(await watch.check(), false, 'no immediate retry');
    c.t += 60_000;
    t.is(await watch.check(), true, 'retried after a full timeout');
    t.is(base.forced, 2);
});

test('ConfirmationWatch is off with a zero timeout', async t => {
    const watch = new ConfirmationWatch(fakeBase({ confirmed: 1, total: 2 }), { timeout: 0, log: quiet });
    t.is(watch.enabled, false);
    watch.start();
    watch.stop();
});
