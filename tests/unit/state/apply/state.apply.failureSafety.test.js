import test from 'brittle';
import Autobase from 'autobase';
import b4a from 'b4a';
import sinon from 'sinon';
import tracCryptoApi from 'trac-crypto-api';
import { createStores, createWallet } from '../../../helpers/autobaseTestHelpers.js';
import { overrideConfig } from '../../../helpers/config.js';
import State from '../../../../src/core/state/State.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
import { applyStateMessageFactory } from '../../../../src/messages/state/applyStateMessageFactory.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { ChangeType, putChange } from '../../../../src/core/state/contracts/ApplyChanges.js';
import { safeEncodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { CustomEventType, EntryType, OperationType } from '../../../../src/utils/constants.js';

async function openState(t, wallet, store = null) {
    if (!store) [store] = await createStores(1, t);
    await store.ready();
    const bootstrap = await Autobase.getLocalKey(store);
    const config = overrideConfig({ bootstrap, enableErrorApplyLogs: false, enableTxApplyLogs: false });
    const state = new State(store.session(), wallet, config);
    t.teardown(() => state.close(), { order: 4 });
    await state.ready();
    return state;
}

async function setup(t) {
    const wallet = await createWallet();
    const reader = await createWallet();
    const state = await openState(t, wallet);
    const bootstrap = state.base.local.key;
    const txv = await tracCryptoApi.hash.blake3(bootstrap);
    const factory = applyStateMessageFactory(wallet, overrideConfig({ bootstrap }));
    const admin = safeEncodeApplyOperation(await factory.buildCompleteAddAdminMessage(wallet.address, bootstrap, txv));
    const disable = safeEncodeApplyOperation(await factory.buildCompleteDisableInitializationMessage(wallet.address, bootstrap, txv));
    const payload = safeEncodeApplyOperation(await factory.buildCompleteAppendWhitelistMessage(wallet.address, reader.address, txv));
    await state.append(admin);
    await state.append(disable);
    return { state, wallet, reader, admin, disable, payload };
}

async function checkpoint({ base }) {
    await base.update();
    const { view, system, local } = base;
    return {
        writerLength: local.length,
        viewLength: view.core.length,
        viewHash: await view.core.treeHash(),
        systemLength: system.core.length,
        systemHash: await system.core.treeHash()
    };
}

test('Whitelist preflight blocks a late failure before publishing a paid operation (#1535)', async t => {
    const { state, wallet, reader, admin, disable, payload } = await setup(t);
    const before = await checkpoint(state);
    const init = nodeEntryUtils.init;
    try {
        nodeEntryUtils.init = () => b4a.alloc(0);
        await t.exception(() => state.appendWhitelist(payload), /failed preflight/);
    } finally {
        nodeEntryUtils.init = init;
    }
    t.alike(await checkpoint(state), before, 'no writer block, fee or license changes');
    t.is(await state.base.view.get(reader.address), null);

    await state.appendWhitelist(payload);
    const after = await checkpoint(state);
    t.is(after.writerLength, before.writerLength + 1);
    t.ok(await state.isAddressWhitelisted(reader.address));
    t.is((await state.base.view.get(EntryType.LICENSE_COUNT)).value.readUInt32BE(0), 2);

    // Replay the exact bytes with the same deterministic store key, bypassing local checks.
    const replay = await openState(t, wallet);
    for (const op of [admin, disable, payload]) await replay.append(op);
    t.alike(after, await checkpoint(replay), 'identical VIEW and SYSTEM roots');
    await t.exception(() => state.appendWhitelist(payload), /failed preflight/);
    await t.exception(() => state.appendWhitelist(disable), /Expected APPEND_WHITELIST/);
    t.alike(await checkpoint(state), after, 'no duplicate or wrong-type blocks');
});

test('Whitelist preflight closes its snapshot on invalid license counters (#1535)', async t => {
    const { state, payload } = await setup(t);
    const { view, local } = state.base;
    const before = local.length;
    const snapshot = sinon.stub(view, 'snapshot');
    try {
        for (const value of [b4a.alloc(3), b4a.alloc(4, 0xff)]) {
            const close = sinon.stub().resolves();
            snapshot.returns({
                get: async key => key === EntryType.LICENSE_COUNT ? { value } : view.get(key),
                close
            });
            await t.exception(() => state.appendWhitelist(payload), /Cannot increment/);
            t.ok(close.calledOnce);
            t.is(local.length, before, 'invalid counter blocks publication');
        }
    } finally {
        snapshot.restore();
    }
});

test('Apply closes its batch and propagates handler and flush errors (#1535)', async t => {
    const { state, payload } = await setup(t);
    const { base } = state;
    const nodes = [{ from: { key: base.local.key }, value: payload }];
    for (const failure of ['get', 'flush']) {
        const calls = [];
        const batch = {
            async get(key) {
                if (failure === 'get') throw new Error('test read failure');
                return base.view.get(key);
            },
            async put() {},
            async flush() {
                calls.push('flush');
                throw new Error('test flush failure');
            },
            async close() { calls.push('close'); }
        };
        const apply = () => state.applyHandler(nodes, { batch: () => batch }, base);
        await t.exception(apply, failure === 'get' ? /test read failure/ : /test flush failure/);
        t.alike(calls, failure === 'get' ? ['close'] : ['flush', 'close']);
    }
});

test('Apply checks the entire change list before staging any effects', async t => {
    const state = await openState(t, await createWallet());
    const key = state.base.local.key;
    const calls = [];
    const batch = { put: async key => calls.push(key) };
    const host = {
        addWriter: async (key, options) => calls.push(['add', key, options]),
        removeWriter: async key => calls.push(['remove', key])
    };
    const events = [];
    const apply = result => state._applyPreparedOperation(result, OperationType.ADD_WRITER, key, batch, host, events);
    const add = { type: ChangeType.ADD_WRITER, key, isIndexer: false };
    const remove = { type: ChangeType.REMOVE_WRITER, key };
    const event = { type: CustomEventType.UNWRITABLE, args: [key] };
    const plan = [add, putChange('first', key), remove, putChange('last', key), { type: ChangeType.QUEUE_EVENT, event }];

    for (const invalid of [
        null, { type: 'UNKNOWN' }, putChange('empty', b4a.alloc(0)),
        { ...add, isIndexer: 0 }, { ...remove, key: b4a.alloc(31) }, { type: ChangeType.QUEUE_EVENT }
    ]) {
        t.is(await apply(state._successApply([...plan, invalid])), Status.FAILURE);
    }
    for (const status of [Status.FAILURE, Status.IGNORE]) {
        t.is(await apply({ status, changes: plan }), status);
    }
    t.alike(calls, [], 'invalid and rejected plans cannot modify membership or the batch');
    t.alike(events, []);

    t.is(await apply(state._successApply(plan)), Status.SUCCESS);
    t.alike(calls, [['add', key, { isIndexer: false }], 'first', ['remove', key], 'last']);
    t.alike(events, [event]);
});
