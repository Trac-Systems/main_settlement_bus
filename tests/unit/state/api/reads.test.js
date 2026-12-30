import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import { EntryType } from '../../../../src/utils/constants.js';
import { uint32ToBuffer, uint64ToBuffer } from '../../../../src/utils/buffer.js';
import { FEE } from '../../../../src/core/state/utils/transaction.js';
import { createStateApi } from './stateApiTestHelpers.js';

test('StateApi reads pending and signed values at their own lengths and forwards read options', async t => {
    const { state, view, signed, unsigned } = createStateApi();
    const key = 'key';
    const options = { wait: false, update: false };
    signed.set(key, b4a.from('signed'));
    unsigned.set(key, b4a.from('pending'));

    t.is(state.getSignedLength(), 7);
    t.is(state.getUnsignedLength(), 10);
    t.alike(state.getFee(), FEE);
    t.alike(await state.get(key), unsigned.get(key));
    t.is(await state.get('missing'), null);
    t.alike(await state.getSigned(key, options), signed.get(key));
    t.ok(view.checkout.calledOnceWithExactly(7));
    const first = view.checkout.firstCall.returnValue;
    t.ok(first.get.calledOnceWithExactly(key, options));
    t.ok(first.close.calledOnce);

    view.core.signedLength = 9;
    t.is(await state.getSigned('missing'), null);
    t.ok(view.checkout.lastCall.calledWithExactly(9));
    const second = view.checkout.lastCall.returnValue;
    t.ok(second.get.calledOnceWithExactly('missing', {}));
    t.ok(second.close.calledOnce);
});

test('StateApi closes signed checkouts even when the underlying read fails', async t => {
    const { state, view } = createStateApi();
    const close = sinon.stub().resolves();
    view.checkout = () => ({ get: sinon.stub().rejects(new Error('read failed')), close });

    await t.exception(() => state.getSigned('key'), /read failed/);
    await t.exception(() => state.getTransactionConfirmedLength('aa'.repeat(32)), /read failed/);
    t.is(close.callCount, 2);
});

test('StateApi issues signed epoch hashes and checks the live TXV window in a single snapshot', async t => {
    const { state, base, view, signed, unsigned } = createStateApi();
    const confirmed = b4a.alloc(32, 1);
    const pending = b4a.alloc(32, 2);
    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    signed.set(EntryType.EPOCH + '1', confirmed);
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(2n));
    unsigned.set(EntryType.EPOCH + '1', confirmed);
    unsigned.set(EntryType.EPOCH + '2', pending);
    Object.defineProperty(base.system, 'indexers', { get() { throw new Error('Unexpected indexer read'); } });

    t.alike(await state.getCurrentTxv(), confirmed);
    t.absent(view.snapshot.called, 'signed epoch issuance is independent of pending state');
    t.ok(view.checkout.calledOnceWithExactly(7));
    t.ok(view.checkout.firstCall.returnValue.close.calledOnce);
    t.alike(await state.getTxvWindow(), { current: pending, previous: confirmed });
    t.ok(view.snapshot.firstCall.returnValue.close.calledOnce);

    unsigned.delete(EntryType.EPOCH + '1');
    await t.exception(() => state.getTxvWindow(), /Invalid TXV window/);
    t.ok(view.snapshot.lastCall.returnValue.close.calledOnce);
    signed.delete(EntryType.EPOCH + '1');
    await t.exception(() => state.getCurrentTxv(), /Invalid current TXV/);
    t.ok(view.checkout.lastCall.returnValue.close.calledOnce);
});

test('StateApi propagates a malformed pending genesis and closes both TXV snapshots', async t => {
    const { state, view, unsigned } = createStateApi();
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(0n));

    await t.exception(() => state.getCurrentTxv(), /Invalid TXV window/);
    t.ok(view.checkout.firstCall.returnValue.close.calledOnce);
    t.ok(view.snapshot.firstCall.returnValue.close.calledOnce);
});

test('StateApi blocks checked publication if the TXV window is unavailable', async t => {
    const { state, base, view, unsigned } = createStateApi();
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    base.append = sinon.stub();

    await t.exception(() => state.appendWithProofOfPublication(
        [b4a.from('tx')], ['aa'.repeat(32)], { checkTxv: true }
    ), /Invalid TXV window/);
    t.absent(base.append.called);
    t.ok(view.snapshot.firstCall.returnValue.close.calledOnce);
});

test('StateApi polls unsigned state until the transaction arrives or its deadline expires', async t => {
    const { state, unsigned, view } = createStateApi();
    const hash = 'ab'.repeat(32);
    const clock = sinon.useFakeTimers();
    try {
        t.is(await state.waitForUnsigned(hash, 0), false);
        t.absent(view.get.called);
        const pending = state.waitForUnsigned(hash, 1000);
        await clock.tickAsync(199);
        t.absent(view.get.called);
        await clock.tickAsync(1);
        t.ok(view.get.calledOnceWithExactly(hash));
        unsigned.set(hash, b4a.from('tx'));
        await clock.tickAsync(200);
        t.is(await pending, true);
        t.is(view.get.callCount, 2);

        view.get.resetHistory();
        const missing = state.waitForUnsigned('other', 30, 10);
        await clock.tickAsync(30);
        t.is(await missing, false);
        t.is(view.get.callCount, 3);
    } finally {
        clock.restore();
    }
});

test('StateApi decodes signed counters, initialization state, licenses and writer indexes', async t => {
    const { state, signed, view } = createStateApi();
    t.is(await state.getWriterLength(), null);
    t.is(await state.getLicenseCount(), null);
    t.is(await state.getAddressByLicenseId(42), null);
    t.is(await state.getWriterIndex(0), null);
    t.is(await state.isInitalizationDisabled(), false);

    signed.set(EntryType.WRITERS_LENGTH, uint32ToBuffer(258));
    signed.set(EntryType.LICENSE_COUNT, uint32ToBuffer(65537));
    signed.set(EntryType.INITIALIZATION, uint32ToBuffer(1));
    t.is(await state.getWriterLength(), 258);
    t.is(await state.getLicenseCount(), 65537);
    t.is(await state.isInitalizationDisabled(), false);
    signed.set(EntryType.INITIALIZATION, uint32ToBuffer(0));
    t.is(await state.isInitalizationDisabled(), true);

    for (const index of [0, Number.MAX_SAFE_INTEGER]) {
        const key = b4a.alloc(32, index === 0 ? 1 : 2);
        signed.set(EntryType.WRITERS_INDEX + index, key);
        t.alike(await state.getWriterIndex(index), key);
    }
    view.checkout.resetHistory();
    t.is(await state.getWriterIndex(-1), null);
    t.is(await state.getWriterIndex(Number.MAX_SAFE_INTEGER + 1), null);
    t.absent(view.checkout.called);
});

test('StateApi looks up deployment records in the requested view only for 32-byte hex keys', async t => {
    const { state, signed, unsigned, view } = createStateApi();
    for (const invalid of [null, '', 'ab', 'xx'.repeat(32), 'aa'.repeat(33)]) {
        t.is(await state.getRegisteredBootstrapEntry(invalid), null);
        t.is(await state.getRegisteredBootstrapEntryUnsigned(invalid), null);
    }
    t.absent(view.checkout.called);
    t.absent(view.get.called);
    const key = '01'.repeat(32);
    signed.set(EntryType.DEPLOYMENT + key, b4a.from('first'));
    unsigned.set(EntryType.DEPLOYMENT + key, b4a.from('second'));
    t.alike(await state.getRegisteredBootstrapEntry(key), b4a.from('first'));
    t.alike(await state.getRegisteredBootstrapEntryUnsigned(key), b4a.from('second'));
});

test('StateApi obtains the confirmation sequence from the signed snapshot', async t => {
    const { state, view } = createStateApi();
    for (const hash of [null, 'ab', 'gg'.repeat(32)]) {
        await t.exception(() => state.getTransactionConfirmedLength(hash), /Invalid hash format/);
    }
    t.absent(view.checkout.called);
    const hash = 'cd'.repeat(32);
    t.is(await state.getTransactionConfirmedLength(hash), null);
    t.ok(view.checkout.firstCall.returnValue.close.calledOnce);
    const get = sinon.stub().resolves({ seq: 4, value: b4a.from('tx') });
    const close = sinon.stub().resolves();
    view.checkout = sinon.stub().returns({ get, close });
    t.is(await state.getTransactionConfirmedLength(hash), 4);
    t.ok(view.checkout.calledOnceWithExactly(view.core.signedLength));
    t.ok(get.calledOnceWithExactly(hash));
    t.ok(close.calledOnce);
});

test('StateApi rejects invalid confirmation ranges before opening a history stream', async t => {
    const { state, view } = createStateApi();
    view.createHistoryStream = sinon.spy();
    for (const args of [[0.5, 1], [0, '1']]) {
        await t.exception(() => state.confirmedTransactionsBetween(...args), /integer/);
    }
    for (const args of [[-1, 1], [0, -1]]) {
        await t.exception(() => state.confirmedTransactionsBetween(...args), /non-negative/);
    }
    await t.exception(() => state.confirmedTransactionsBetween(4, 3), /greater than or equal/);
    await t.exception(() => state.confirmedTransactionsBetween(7, 8), /Invalid range/);
    t.alike(await state.confirmedTransactionsBetween(2, 2), []);
    t.absent(view.createHistoryStream.called);
});

test('StateApi scans only signed history and returns transaction and epoch hashes in sequence', async t => {
    const { state, view } = createStateApi();
    const tx = 'aa'.repeat(32);
    const epoch = 'bb'.repeat(32);
    const entries = [
        { type: 'put', key: tx, seq: 1 },
        { type: 'del', key: tx, seq: 2 },
        { type: 'put', key: EntryType.EPOCH_HASH + 'ab', seq: 3 },
        { type: 'put', key: EntryType.EPOCH_HASH + 'zz'.repeat(32), seq: 4 },
        { type: 'put', key: EntryType.EPOCH_CURRENT, seq: 5 },
        { type: 'put', key: EntryType.EPOCH_HASH + epoch, seq: 6 },
        { type: 'put', key: 'cc'.repeat(32), seq: 7 },
    ];
    view.createHistoryStream = sinon.spy(async function* ({ gte, lte }) {
        yield* entries.filter(item => item.seq >= gte && item.seq <= lte);
    });
    t.alike(await state.confirmedTransactionsBetween(1, 10), [
        { hash: tx, confirmed_length: 1 },
        { hash: epoch, confirmed_length: 6 },
    ]);
    t.ok(view.createHistoryStream.calledOnceWithExactly({ gte: 1, lte: 6 }));
    t.alike(await state.confirmedTransactionsBetween(2, 6), []);
});
