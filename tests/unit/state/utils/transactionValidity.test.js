import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import { EntryType } from '../../../../src/utils/constants.js';
import { uint64ToBuffer } from '../../../../src/utils/buffer.js';
import { readTxvs } from '../../../../src/core/state/utils/transactionValidity.js';

function fixture() {
    const records = new Map();
    const view = { get: async key => records.has(key) ? { value: records.get(key) } : null };
    const legacy = b4a.alloc(32, 0xaa);
    const getLegacy = sinon.stub().resolves(legacy);
    const read = (activation, allowPrevious = true) => readTxvs(view, activation, getLegacy, { allowPrevious });
    return { records, legacy, getLegacy, read };
}

test('TXV preserves the indexer rule until genesis and the configured activation epoch', async t => {
    const { records, legacy, getLegacy, read } = fixture();
    const fork = uint64ToBuffer(255n);
    t.alike(await read(uint64ToBuffer(0n)), [legacy]);
    records.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(254n));
    t.alike(await read(fork), [legacy]);
    records.set(EntryType.EPOCH_CURRENT, fork);

    const first = b4a.alloc(32, 1);
    const second = b4a.alloc(32, 2);
    records.set(EntryType.EPOCH + '254', b4a.alloc(32, 3));
    records.set(EntryType.EPOCH + '255', first);
    t.alike(await read(fork), [first], 'the pre-fork epoch cannot authorize transactions');
    records.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(256n));
    records.set(EntryType.EPOCH + '256', second);
    t.alike(await read(fork, false), [second], 'broadcast accepts only this epoch');
    t.alike(await read(fork), [second, first], 'apply also accepts the last active epoch');
    t.alike(records.get(EntryType.EPOCH_CURRENT), uint64ToBuffer(256n), 'the stored pointer is unchanged');
    t.is(getLegacy.callCount, 2);
});

test('TXV keeps uint64 epoch IDs exact above Number.MAX_SAFE_INTEGER', async t => {
    const { records, read } = fixture();
    const epoch = (1n << 64n) - 1n;
    const current = b4a.alloc(32, 0xfe);
    const previous = b4a.alloc(32, 0xfd);
    records.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(epoch));
    records.set(EntryType.EPOCH + epoch, current);
    records.set(EntryType.EPOCH + (epoch - 1n), previous);
    t.alike(await read(uint64ToBuffer(0n)), [current, previous]);
});

test('TXV treats invalid configuration or incomplete epoch records as read errors', async t => {
    const { records, getLegacy, read } = fixture();
    const genesis = uint64ToBuffer(0n);
    for (const activation of [undefined, null, b4a.alloc(7), b4a.alloc(9)]) {
        await t.exception(() => read(activation), /Invalid TXV activation epoch/);
    }
    for (const value of [b4a.alloc(7), b4a.alloc(9)]) {
        records.set(EntryType.EPOCH_CURRENT, value);
        await t.exception(() => read(genesis), /Invalid current epoch/);
    }
    records.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    records.set(EntryType.EPOCH + '1', b4a.alloc(31));
    await t.exception(() => read(genesis), /epoch hash for 1/);
    records.set(EntryType.EPOCH + '1', b4a.alloc(32));
    await t.exception(() => read(genesis), /epoch hash for 0/);
    t.absent(getLegacy.called);
});
