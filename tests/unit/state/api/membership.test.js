import test from 'brittle';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { EntryType } from '../../../../src/utils/constants.js';
import { NodeRole } from '../../../../src/core/state/utils/roles.js';
import nodeEntry from '../../../../src/core/state/utils/nodeEntry.js';
import adminEntry from '../../../../src/core/state/utils/adminEntry.js';
import { createStateApi } from './stateApiTestHelpers.js';

function member(id) {
    const key = b4a.alloc(32, id);
    const address = tracCryptoApi.address.encode('trac', b4a.alloc(32, id + 10));
    const bytes = b4a.from(address);
    return { key, address, bytes, registryKey: EntryType.WRITER_ADDRESS + key.toString('hex') };
}

const admin = member(1);
const writer = member(2);
const indexer = member(3);

function setupAdmin() {
    const fixture = createStateApi();
    fixture.base.isIndexer = true;
    fixture.state._wallet = { address: admin.address };
    fixture.signed.set(EntryType.ADMIN, adminEntry.encode(admin.bytes, admin.key, 'trac'));
    fixture.unsigned.set(admin.address, nodeEntry.init(admin.key, NodeRole.INDEXER));
    return fixture;
}

test('StateApi distinguishes signed and pending roles and decodes the license registry', async t => {
    const { state, signed, unsigned } = createStateApi();
    const { address, bytes, key } = writer;
    t.is(await state.getNodeEntry(address), null);
    t.is(await state.getNodeEntryUnsigned(address), null);
    t.is(await state.isAddressWhitelisted(address), false);
    signed.set(address, nodeEntry.init(key, NodeRole.READER));
    unsigned.set(address, nodeEntry.init(key, NodeRole.WRITER));
    t.is(await state.isAddressWhitelisted(address), false);
    t.is((await state.getNodeEntry(address)).isWriter, false);
    t.is((await state.getNodeEntryUnsigned(address)).isWriter, true);
    signed.set(address, nodeEntry.init(key, NodeRole.WHITELISTED));
    signed.set(EntryType.LICENSE_INDEX + 42, bytes);
    t.is(await state.isAddressWhitelisted(address), true);
    t.is(await state.getAddressByLicenseId(42), address);
    signed.set(EntryType.LICENSE_INDEX + 42, b4a.from('bad address'));
    t.is(await state.getAddressByLicenseId(42), null);
});

test('StateApi allows local validation only for a writable non-indexer with a current writer role', async t => {
    const { state, base, unsigned } = createStateApi();
    t.is(await state.allowedToValidate(writer.address), false);
    for (const [writable, isIndexer, role, expected] of [
        [true, false, NodeRole.WRITER, true],
        [false, false, NodeRole.WRITER, false],
        [true, true, NodeRole.WRITER, false],
        [true, false, NodeRole.INDEXER, false],
        [true, false, NodeRole.WHITELISTED, false],
    ]) {
        base.writable = writable;
        base.isIndexer = isIndexer;
        unsigned.set(writer.address, nodeEntry.init(writer.key, role));
        t.is(state.isWritable(), writable);
        t.is(state.isIndexer(), isIndexer);
        t.is(await state.allowedToValidate(writer.address), expected);
    }
});

test('StateApi requires signed and pending writer roles to agree before admitting a remote validator', async t => {
    const { state, signed, unsigned } = createStateApi();
    const { address, key } = writer;
    t.is(await state.isValidatorAddress(address), false);
    unsigned.set(address, nodeEntry.init(key, NodeRole.WRITER));
    t.is(await state.isValidatorAddress(address), false, 'promotion is pending');
    signed.set(address, nodeEntry.init(key, NodeRole.INDEXER));
    t.is(await state.isValidatorAddress(address), false, 'indexer demotion is pending');
    signed.set(address, nodeEntry.init(key, NodeRole.WRITER));
    t.is(await state.isValidatorAddress(address), true);
    unsigned.set(address, nodeEntry.init(key, NodeRole.WHITELISTED));
    t.is(await state.isValidatorAddress(address), false, 'removal takes effect immediately');
    unsigned.set(address, nodeEntry.init(key, NodeRole.INDEXER));
    t.is(await state.isValidatorAddress(address), false, 'ordinary indexers cannot validate');
});

test('StateApi checks both the signed admin address and the current writing key', async t => {
    const { state, base, signed, unsigned } = setupAdmin();
    t.alike(await state.getAdminEntry(), { address: admin.address, wk: admin.key });
    t.is(await state.isAdmin(), true);
    t.is(await state.isAdminAddress(admin.address), true);
    t.is(await state.isAdminAddress(writer.address), false);

    base.writable = false;
    t.is(await state.isAdminAllowedToValidate(), false);
    base.writable = true;
    base.isIndexer = false;
    t.is(await state.isAdminAllowedToValidate(), false);
    base.isIndexer = true;
    state._wallet = { address: writer.address };
    t.is(await state.isAdmin(), false);
    state._wallet = { address: admin.address };
    signed.set(EntryType.ADMIN, adminEntry.encode(admin.bytes, indexer.key, 'trac'));
    t.is(await state.isAdminAllowedToValidate(), false, 'old local writing key');
    t.is(await state.isValidatorAddress(admin.address), false, 'old registered writing key');
    state.writingKey = indexer.key;
    unsigned.set(admin.address, nodeEntry.init(indexer.key, NodeRole.INDEXER));
    t.is(await state.isAdmin(), true);
    t.is(await state.isValidatorAddress(admin.address), true);

    signed.clear();
    t.is(await state.getAdminEntry(), null);
    t.is(await state.isAdmin(), false);
    t.is(await state.isAdminAddress(admin.address), false);
    t.is(await state.isValidatorAddress(admin.address), false);
});

test('StateApi counts distinct active writers and invalidates both cached counts on system changes', async t => {
    const { state, base, unsigned } = setupAdmin();
    const alias = member(4);
    const removed = member(5);
    const unknown = member(6);
    const malformed = member(7);
    for (const actor of [admin, writer, indexer, removed]) unsigned.set(actor.registryKey, actor.bytes);
    unsigned.set(alias.registryKey, writer.bytes);
    unsigned.set(malformed.registryKey, b4a.from('invalid'));
    const entries = [
        { key: admin.key, value: { isIndexer: true } },
        { key: indexer.key, value: { isIndexer: true } },
        { key: writer.key, value: {} },
        { key: alias.key, value: {} },
        { key: removed.key, value: { isRemoved: true } },
        { key: unknown.key, value: {} },
        { key: malformed.key, value: {} },
        { key: b4a.alloc(32), value: null },
        { key: null, value: {} },
    ];
    base.system.list = async function* () { yield* entries; };
    t.is(await state.getActiveWriterCount(), 2);
    t.is(await state.getActiveWriterCount(true), 1);
    t.is(await state.getActiveWriterCount(false), 2);
    t.is(await state.isAdminAllowedToValidate(), true);
    t.is(await state.isValidatorAddress(admin.address), true);
    t.is(base.update.callCount, 2, 'one refresh for each cache key');

    unsigned.set(unknown.registryKey, unknown.bytes);
    base.system.core.length++;
    t.is(await state.getActiveWriterCount(), 3);
    t.is(await state.isAdminAllowedToValidate(), false, 'two ordinary writers reach the limit');
    t.is(await state.isValidatorAddress(admin.address), false);
    t.is(base.update.callCount, 4);
});

test('StateApi refreshes a temporarily missing system view before counting writers', async t => {
    const { state, base, unsigned } = createStateApi();
    unsigned.set(writer.registryKey, writer.bytes);
    const system = base.system;
    system.list = () => [{ key: writer.key, value: {} }];
    base.system = null;
    base.update.callsFake(async () => { base.system = system; });
    t.is(await state.getActiveWriterCount(), 1);
    t.is(await state.getActiveWriterCount(), 1);
    t.is(base.update.callCount, 2, 'the recovered system length supersedes the temporary cache key');
});

test('StateApi resolves indexer addresses from signed records and writer keys from the live view', async t => {
    const { state, base, view, signed, unsigned } = createStateApi();
    const options = { wait: false, update: false };
    t.is(await state.indexerCount(), 0);
    t.is(await state.isIndexerAddress(writer.address), false);
    base.system.indexers = [{ key: admin.key }, { key: indexer.key }];
    t.is(await state.indexerCount(), 2);
    t.alike(await state.getIndexersEntry(), base.system.indexers);
    t.is(await state.isWkInIndexersEntry(null), false);
    t.is(await state.isWkInIndexersEntry(writer.key), false);
    t.is(await state.isWkInIndexersEntry(b4a.from(indexer.key)), true);
    t.is(await state.isIndexerAddress('invalid'), false);
    t.absent(view.checkout.called);
    signed.set(indexer.registryKey, indexer.bytes);
    t.is(await state.isIndexerAddress(indexer.address, options), true);
    t.ok(view.checkout.lastCall.returnValue.get.calledOnceWithExactly(indexer.registryKey, options));
    t.is(await state.isIndexerAddress(writer.address), false);
    const hex = indexer.key.toString('hex');
    t.is(await state.getRegisteredWriterKey(hex), null);
    unsigned.set(indexer.registryKey, indexer.bytes);
    t.alike(await state.getRegisteredWriterKey(hex), indexer.bytes);
});

test('StateApi hashes indexer keys in system order independently of writer lengths', async t => {
    const { state, base } = createStateApi();
    const expected = await tracCryptoApi.hash.blake3(b4a.concat([indexer.key, admin.key]));
    base.system.indexers = [{ key: indexer.key, length: 1 }, { key: admin.key, length: 2 }];
    t.alike(await state.getIndexerSequenceState(), expected);
    base.system.indexers[0].length++;
    t.alike(await state.getIndexerSequenceState(), expected);
    base.system.indexers.reverse();
    t.absent(b4a.equals(await state.getIndexerSequenceState(), expected));
});
