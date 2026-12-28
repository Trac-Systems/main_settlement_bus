import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import Hypercore from 'hypercore';
import crypto from 'hypercore-crypto';
import compactEncoding from 'compact-encoding';
import { wire } from 'hypercore/lib/messages.js';
import remote from 'hypercore/lib/fully-remote-proof.js';
import { address } from 'trac-crypto-api';
import { MAX_PENDING_EVENTS, StateEventQueue } from '../../../../src/core/state/StateEventQueue.js';
import nodeEntry from '../../../../src/core/state/utils/nodeEntry.js';
import { NodeRole } from '../../../../src/core/state/utils/roles.js';
import { CustomEventType, EntryType } from '../../../../src/utils/constants.js';
import { createStateApi } from './stateApiTestHelpers.js';

test('StateApi checks each confirmed transaction against the signed checkout once', async t => {
    const { state, view, unsigned } = createStateApi();
    const events = [];
    state._stateEventQueue = new StateEventQueue();
    state._emitEvent = (...args) => events.push(args);
    const type = CustomEventType.CONSENSUS_CONFIG_CHANGED;
    const first = { type, txHash: 'first', args: [] };
    const signed = new Map([['first', { seq: 7 }], ['second', { seq: 8 }]]);
    view.checkout = sinon.spy(() => ({ get: sinon.spy(key => signed.get(key)), close: sinon.stub().resolves() }));
    unsigned.set('reverted', b4a.from('reverted config'));
    state._stateEventQueue.enqueue([first, first, { type, txHash: 'reverted', args: [] }], 8, 7);
    state._stateEventQueue.enqueue([first, { type, txHash: 'second', args: [] }], 9, 8);
    await state.handleViewUpdate();
    t.alike(events, []);
    t.absent(view.checkout.called);
    await state.handleViewUpdate(8);
    t.alike(events, [[type]]);
    view.core.signedLength = 9;
    await Promise.all([state.handleViewUpdate(), state.handleViewUpdate()]);
    t.alike(events, [[type], [type]]);
    t.alike(view.checkout.args, [[8], [9]]);
    t.alike(view.checkout.firstCall.returnValue.get.args.map(([key]) => key), ['first', 'reverted']);
    t.ok(view.checkout.returnValues.every(checkout => checkout.close.calledOnce));
});

test('StateApi only publishes role changes matching the signed transaction and final role', async t => {
    const { state, signed, unsigned } = createStateApi();
    const key = b4a.alloc(32, 1);
    const account = address.encode('trac', key);
    const { IS_INDEXER, IS_NON_INDEXER, UNWRITABLE } = CustomEventType;
    const events = [];
    state._stateEventQueue = new StateEventQueue();
    state._emitEvent = (...args) => events.push(args);
    signed.set(account, nodeEntry.init(key, NodeRole.WRITER));
    unsigned.set(account, nodeEntry.init(key, NodeRole.INDEXER));
    for (const tx of ['promote', 'demote', 'remove']) signed.set(tx, b4a.from(tx));
    state._stateEventQueue.enqueue([
        { type: IS_INDEXER, txHash: 'promote', args: [key] },
        { type: IS_NON_INDEXER, txHash: 'demote', args: [key] },
        { type: IS_NON_INDEXER, txHash: 'demote', args: [key] },
        { type: UNWRITABLE, txHash: 'remove', args: [key] },
    ], 7, 1);
    await state.handleViewUpdate();
    t.alike(events, [[IS_NON_INDEXER, key]]);
    signed.set(account, nodeEntry.init(key, NodeRole.INDEXER));
    state._stateEventQueue.enqueue([{ type: IS_INDEXER, txHash: 'reverted', args: [key] }], 8, 7);
    await state.handleViewUpdate(8);
    t.alike(events, [[IS_NON_INDEXER, key]], 'a matching role alone does not confirm the transaction');
});

test('StateApi refreshes membership on each new fast-forward and only publishes new consensus configs', async t => {
    const { state, view } = createStateApi();
    const queue = new StateEventQueue();
    state._stateEventQueue = queue;
    const events = [];
    state._emitEvent = type => events.push(type);
    const { CONSENSUS_CONFIG_CHANGED, MEMBERSHIP_RESYNC } = CustomEventType;
    const config = { value: b4a.from([0, 0, 0, 1]), seq: 7 };
    view.checkout = () => ({ get: key => key === EntryType.CONSENSUS_CONFIG_CURRENT ? config : null, close: async () => {} });
    queue.clear(7);
    async function fastForward(length) {
        queue.fastForward(length);
        await state.handleViewUpdate(length);
        return events.splice(0);
    }
    t.alike(await fastForward(10), [CONSENSUS_CONFIG_CHANGED, MEMBERSHIP_RESYNC]);
    t.alike(await fastForward(10), [], 'repeating the checkpoint emits nothing');
    t.alike(await fastForward(12), [MEMBERSHIP_RESYNC], 'the config is unchanged');
});

test('StateApi recovers the signed config and requests one membership refresh after overflow', async t => {
    const { state, view } = createStateApi();
    const queue = new StateEventQueue({ warn: () => {} });
    state._stateEventQueue = queue;
    const events = [];
    state._emitEvent = type => events.push(type);
    const type = CustomEventType.CONSENSUS_CONFIG_CHANGED;
    const config = { value: b4a.from([0, 0, 0, 2]), seq: 8 };
    const get = sinon.stub().callsFake(key => key === EntryType.CONSENSUS_CONFIG_CURRENT ? config : null);
    view.checkout = sinon.spy(() => ({ get, close: async () => {} }));
    queue.clear(7);
    queue.enqueue([{ type, txHash: 'evicted' }], 10, 7);
    for (let i = 0; i < MAX_PENDING_EVENTS; i++) {
        queue.enqueue([{ type, txHash: 'reverted' }], 11 + i, 10 + i);
    }

    await state.handleViewUpdate(9);
    t.absent(view.checkout.called);
    get.onFirstCall().rejects(new Error('signed block unavailable'));
    await t.exception(() => state.handleViewUpdate(11), /signed block unavailable/);
    t.alike(events, [], 'no notifications on a failed read');
    await state.handleViewUpdate(11);
    await state.handleViewUpdate(12);
    t.alike(events, [type, CustomEventType.MEMBERSHIP_RESYNC]);
    t.absent(get.calledWith('evicted'), 'recovery uses the signed pointer');
});

test('StateApi authorizes an epoch inside the write queue at the next available position', async t => {
    const { state, base } = createStateApi();
    const first = b4a.from('transaction');
    const epoch = b4a.from('epoch');
    const writes = [];
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    base.append = async payload => {
        if (payload === first) await pending;
        writes.push(payload);
        return ++base.local.length;
    };
    const authorize = sinon.spy(async () => {
        t.alike(writes, [first], 'the earlier transaction has finished and the epoch has not been written');
    });

    const firstWrite = state.append(first);
    const epochWrite = state.appendEpoch(epoch, authorize);
    t.absent(authorize.called);
    release();
    t.is(await firstWrite, 1);
    t.is(await epochWrite, 2);
    t.ok(authorize.calledOnceWithExactly({ writerKey: base.local.key.toString('hex'), from: 1 }));
    t.alike(writes, [first, epoch]);
});

test('StateApi skips an unauthorized epoch and continues processing writes', async t => {
    const { state, base } = createStateApi();
    base.append = sinon.stub().resolves(1);
    const deny = sinon.stub().rejects(new Error('selection expired'));
    await t.exception(() => state.appendEpoch(b4a.from('expired'), deny), /selection expired/);
    t.absent(base.append.called);
    const next = b4a.from('next');
    t.is(await state.append(next), 1);
    t.ok(base.append.calledOnceWithExactly(next));
});

async function publisher(t) {
    const { state, base } = createStateApi();
    const core = new Hypercore(await t.tmp(), { compat: false });
    t.teardown(() => core.close(), { order: 1 });
    await core.ready();
    base.local = core;
    base.append = async batch => (await core.append(batch)).length;
    return { state, base, core };
}

test('StateApi creates a verifiable receipt per transaction at the correct offset', async t => {
    const { state, core } = await publisher(t);
    await core.append(b4a.from('prior block'));
    const batch = [b4a.from('first'), b4a.from('second')];
    const hashes = ['aa'.repeat(32), 'bb'.repeat(32)];
    const snapshot = sinon.spy(core, 'snapshot');
    const receipts = await state.appendWithProofOfPublication(batch, hashes);
    t.is(receipts.length, 2);
    t.ok(snapshot.calledOnce);
    t.ok(snapshot.firstCall.returnValue.closed, 'the publication snapshot is closed');
    t.ok(receipts[0].timestamp instanceof Date);
    for (const [i, receipt] of receipts.entries()) {
        t.is(receipt.txHash, hashes[i]);
        t.alike(receipt.completeTx, batch[i]);
        t.is(receipt.blockNumber, i + 1);
        t.is(receipt.timestamp, receipts[0].timestamp);
        t.is(receipt.proofError, null);
        const { proof } = await state.verifyProofOfPublication(receipt.proof);
        t.alike(proof.block.value, batch[i]);
        t.is(proof.block.index, i + 1);
        t.is(proof.upgrade.length, 3);
    }
});

test('StateApi rejects publication proofs with missing required fields or inconsistent identity and contents', async t => {
    const { state, core } = await publisher(t);
    const [receipt] = await state.appendWithProofOfPublication([b4a.from('tx')], ['aa'.repeat(32)]);
    const { proof } = await state.verifyProofOfPublication(receipt.proof);
    const invalid = /Proof of publication verification failed/;
    const wrongKey = b4a.from(receipt.proof);
    wrongKey[0] ^= 1;
    await t.exception(() => state.verifyProofOfPublication(wrongKey), invalid);

    for (const change of [
        { manifest: null },
        { manifest: { ...proof.manifest, allowPatch: true } },
        { block: null },
        { upgrade: null },
        { upgrade: { ...proof.upgrade, start: 1 } },
        { block: { ...proof.block, value: b4a.from('different') } },
    ]) {
        const data = compactEncoding.encode(wire.data, { ...proof, ...change });
        const bytes = b4a.concat([core.discoveryKey, data]);
        await t.exception(() => state.verifyProofOfPublication(bytes), invalid);
    }
});

test('StateApi requires a signed head beyond the inherited Hypercore prologue', async t => {
    const { state, core: source } = await publisher(t);
    await source.append(['first', 'second']);
    const prologue = { length: source.length, hash: await source.treeHash() };
    const keyPair = crypto.keyPair();
    const writer = new Hypercore(await t.tmp(), {
        keyPair, manifest: { signers: [{ publicKey: keyPair.publicKey }], prologue },
    });
    t.teardown(() => writer.close(), { order: 1 });
    await writer.ready();
    await writer.core.copyPrologue(source.state);
    const block = await source.get(0);
    const inherited = await remote.proof(writer, { index: 0, block });
    await t.exception(() => state.verifyProofOfPublication(inherited), /Proof of publication verification failed/);

    await writer.append('third');
    const signed = await remote.proof(writer, { index: 0, block });
    const { proof } = await state.verifyProofOfPublication(signed);
    t.alike(proof.block.value, block);
    t.alike(proof.manifest.prologue, prologue);
});

test('StateApi reports failed publication proofs separately and retains later valid receipts', async t => {
    const { state, base, core } = await publisher(t);
    const batch = ['absent', 'error', 'unknown', 'present'].map(value => b4a.from(value));
    const hashes = ['a', 'b', 'c', 'd'];
    let snapshot;
    base.local = {
        snapshot() {
            snapshot = core.snapshot();
            const get = sinon.stub(snapshot, 'get').callThrough();
            get.withArgs(0).resolves(null);
            const proof = sinon.stub(snapshot, 'proof').callThrough();
            proof.onFirstCall().rejects(new Error('read failed'));
            proof.onSecondCall().callsFake(() => Promise.reject(null));
            return snapshot;
        },
    };
    const log = sinon.stub(console, 'error');
    let receipts;
    try {
        receipts = await state.appendWithProofOfPublication(batch, hashes);
    } finally {
        log.restore();
    }

    t.ok(snapshot.closed);
    t.ok(snapshot.get.calledWithExactly(0, { raw: true, wait: false }));
    t.alike(receipts.map(r => r.txHash), hashes);
    t.alike(receipts.map(r => r.completeTx), batch);
    t.alike(receipts.slice(0, 3).map(r => r.proof), [null, null, null]);
    t.alike(receipts.map(r => r.proofError), [
        'Missing raw block after append (block=0, start=0, end=4)',
        'Proof generation failed (block=1, start=0, end=4): read failed',
        'Proof generation failed (block=2, start=0, end=4): unknown error',
        null,
    ]);
    const { proof } = await state.verifyProofOfPublication(receipts[3].proof);
    t.alike(proof.block.value, batch[3]);
    t.ok(log.calledOnceWithExactly('appendWithProof completed with 3 proof failures (batch=4)'));
});

test('StateApi propagates append and raw read errors and closes the snapshot after a failed read', async t => {
    const { state, base } = createStateApi();
    const batch = [b4a.from('tx')];
    const snapshot = {
        ready: sinon.stub().resolves(),
        get: sinon.stub().rejects(new Error('read failed')),
        close: sinon.stub().resolves(),
    };
    base.local.snapshot = sinon.stub().returns(snapshot);
    base.append = sinon.stub().rejects(new Error('append failed'));
    const publish = () => state.appendWithProofOfPublication(batch, ['hash']);
    await t.exception(publish, /append failed/);
    t.absent(base.local.snapshot.called);
    base.append.resolves(1);
    await t.exception(publish, /read failed/);
    t.ok(snapshot.close.calledOnce);
});
