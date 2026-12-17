import test from 'brittle';
import Autobase from 'autobase';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { createStores, createWallet } from '../../../helpers/autobaseTestHelpers.js';
import { overrideConfig } from '../../../helpers/config.js';
import State from '../../../../src/core/state/State.js';
import { applyStateMessageFactory } from '../../../../src/messages/state/applyStateMessageFactory.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { ChangeType, putChange } from '../../../../src/core/state/contracts/ApplyChanges.js';
import { safeEncodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { CustomEventType, OperationType } from '../../../../src/utils/constants.js';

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
