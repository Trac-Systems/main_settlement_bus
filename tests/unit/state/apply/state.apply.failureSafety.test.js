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
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { ChangeType, putChange } from '../../../../src/core/state/contracts/ApplyChanges.js';
import { safeDecodeApplyOperation, safeEncodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { CustomEventType, EntryType, OperationType } from '../../../../src/utils/constants.js';
import { getPendingWhitelist, setPendingWhitelist } from '../../../../src/utils/migrationUtils.js';
import { buildAddAdminRequesterPayload } from './addAdmin/addAdminScenarioHelpers.js';
import { initializeBalances, whitelistAddress } from './common/commonScenarioHelper.js';
import { setupAddWriterScenario, buildAddWriterPayload, buildRemoveWriterPayload, selectWriterPeer } from './addWriter/addWriterScenarioHelpers.js';
import { buildAddIndexerPayload } from './addIndexer/addIndexerScenarioHelpers.js';
import { setupRemoveIndexerScenario, buildRemoveIndexerPayload } from './removeIndexer/removeIndexerScenarioHelpers.js';
import { buildBanValidatorPayload } from './banValidator/banValidatorScenarioHelpers.js';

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

async function setup(t, store = null) {
    const wallet = await createWallet();
    const reader = await createWallet();
    const state = await openState(t, wallet, store);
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

test('Whitelist confirmation distinguishes a pending append from a signed rejection', async t => {
    const { state, wallet, reader, payload } = await setup(t);
    const writerKey = state.writingKey.toString('hex');
    const factory = applyStateMessageFactory(wallet, overrideConfig({ bootstrap: state.base.local.key }));
    const other = await factory.buildCompleteAppendWhitelistMessage(
        wallet.address, reader.address, await state.getIndexerSequenceState()
    );
    const otherPayload = safeEncodeApplyOperation(other);
    await state._preflightWhitelist(otherPayload);
    const receipt = {
        writerKey,
        writerLength: state.base.local.length + 1,
        txHash: safeDecodeApplyOperation(payload).aco.tx.toString('hex')
    };
    t.is(await state.getWhitelistOutcome(receipt), 'pending');
    t.is(await state.appendWhitelist(payload), receipt.writerLength);
    t.is(await state.getWhitelistOutcome(receipt), 'confirmed');

    // Both passed preflight, but the first publication has since taken the address.
    const before = await checkpoint(state);
    const writerLength = await state.append(otherPayload);
    const after = await checkpoint(state);
    t.is(after.viewLength, before.viewLength);
    t.ok(after.systemLength > before.systemLength);
    t.is(await state.getWhitelistOutcome({ writerKey, writerLength, txHash: other.aco.tx.toString('hex') }), 'rejected');
    t.is(await state.getWhitelistOutcome(receipt), 'confirmed');
});

test('A pending whitelist publication survives a restart and can be cleared locally', async t => {
    const [store] = await createStores(1, t);
    const { state, wallet, reader, payload } = await setup(t, store);
    const receipt = {
        writerKey: state.writingKey.toString('hex'),
        txHash: safeDecodeApplyOperation(payload).aco.tx.toString('hex'),
        migrationNumber: 1
    };
    const before = state.base.local.length;
    const writerLength = await state.appendWhitelist(payload, async from => {
        t.is(from, before);
        await setPendingWhitelist(state.base, reader.address, { ...receipt, from });
        await state.base.append(null);
    });
    await state.close();
    const reopened = await openState(t, wallet, store);
    const pending = await getPendingWhitelist(reopened.base, reader.address);
    t.alike(pending, { ...receipt, writerLength });
    t.is(await reopened.getWhitelistOutcome(pending), 'confirmed');
    await setPendingWhitelist(reopened.base, reader.address, null);
    t.is(await getPendingWhitelist(reopened.base, reader.address), null);
});

test('An interruption after saving a whitelist marker leaves an unpublished address retryable', async t => {
    const { state, reader, payload } = await setup(t);
    const before = state.base.local.length;
    await t.exception(() => state.appendWhitelist(payload, async from => {
        await setPendingWhitelist(state.base, reader.address, {
            from, writerKey: state.writingKey.toString('hex'),
            txHash: safeDecodeApplyOperation(payload).aco.tx.toString('hex'), migrationNumber: 1
        });
        throw new Error('interrupted before append');
    }), /interrupted before append/);
    t.is(state.base.local.length, before);
    t.is(await getPendingWhitelist(state.base, reader.address), null);
    t.is(await state.appendWhitelist(payload), before + 1);
});

test('Whitelist preflight blocks a late failure before publishing a paid operation', async t => {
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

test('Whitelist preflight closes its snapshot on invalid license counters', async t => {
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

test('Apply closes its batch and propagates handler and flush errors', async t => {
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

for (const [operation, setupScenario, buildPayload] of [
    ['ADD_WRITER', setupAddWriterScenario, buildAddWriterPayload],
    ['REMOVE_INDEXER', setupRemoveIndexerScenario, buildRemoveIndexerPayload]
]) {
    test(`${operation} reads the account before changing membership and skips the legacy writer index`, async t => {
        const context = await setupScenario(t);
        const { base, state, wallet } = context.adminBootstrap;
        const writer = selectWriterPeer(context);
        const address = writer.wallet.address;
        const payload = await buildPayload(context);
        const op = safeDecodeApplyOperation(payload);
        const calls = [];
        const host = {
            system: base.system,
            addWriter: async () => calls.push('addWriter'),
            removeWriter: async () => calls.push('removeWriter')
        };
        const batch = {
            async get(key) {
                if (key === address) throw new Error('test account read failure');
                return base.view.get(key);
            },
            put: async key => calls.push(key),
            flush: async () => calls.push('flush'),
            close: async () => calls.push('close')
        };
        const nodes = [{ from: { key: base.local.key }, value: payload }];
        await t.exception(() => state.applyHandler(nodes, { batch: () => batch }, host), /test account read failure/);
        t.alike(calls, ['close'], 'no membership or batch mutations');

        calls.length = 0;
        batch.get = async key => {
            if (key === EntryType.WRITERS_LENGTH || key.startsWith(EntryType.WRITERS_INDEX)) {
                throw new Error('Unexpected legacy writer index read');
            }
            return base.view.get(key);
        };
        await state.applyHandler(nodes, { batch: () => batch }, host);
        const membership = operation === 'ADD_WRITER'
            ? ['addWriter', address, EntryType.WRITER_ADDRESS + writer.base.local.key.toString('hex')]
            : ['removeWriter', 'addWriter', address];
        t.alike(calls, [...membership, wallet.address, (op.rao ?? op.aco).tx.toString('hex'), 'flush', 'close']);
    });
}

test('ADD_ADMIN prepares all seven writes together or rejects the full operation', async t => {
    const wallet = await createWallet();
    const state = await openState(t, wallet);
    const { base } = state;
    await base.append(null);
    await base.update();
    const value = await buildAddAdminRequesterPayload({ adminBootstrap: { base, wallet } });
    const op = safeDecodeApplyOperation(value);
    const node = { from: { key: base.local.key }, value };
    const prepare = async (conflict, value) => {
        const batch = { get: async key => key === conflict ? { value } : base.view.get(key) };
        return state._handleApplyAddAdminOperation(op, base.view, base, node, batch);
    };
    for (const [key, count] of [
        [EntryType.LICENSE_COUNT, b4a.alloc(4, 0xff)],
        [EntryType.LICENSE_INDEX + 1, op.address]
    ]) {
        const result = await prepare(key, count);
        t.is(result.status, Status.FAILURE);
        t.alike(result.changes, []);
    }
    const result = await prepare(EntryType.WRITERS_LENGTH, b4a.alloc(4, 0xff));
    t.is(result.status, Status.SUCCESS);
    t.ok(result.changes.every(change => change.type === ChangeType.PUT));
    t.alike(result.changes.map(change => change.key), [
        EntryType.LICENSE_COUNT, EntryType.LICENSE_INDEX + 1, wallet.address,
        EntryType.WRITER_ADDRESS + base.local.key.toString('hex'),
        EntryType.ADMIN, EntryType.INITIALIZATION, op.cao.tx.toString('hex')
    ]);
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

test('A late writer preparation failure leaves the signed operation available for retry in the same batch', async t => {
    const context = await setupAddWriterScenario(t);
    const { state, base } = context.adminBootstrap;
    const add = await buildAddWriterPayload(context);
    const remove = await buildRemoveWriterPayload(context);
    const start = base.view.core.length;
    const stake = sinon.stub(state, '_stakeBalanceApply').callThrough();
    const withdraw = sinon.stub(state, '_withdrawStakedBalanceApply').callThrough();
    const commit = sinon.spy(state, '_commitPreparedOperation');
    const penalty = sinon.spy(state, '_validatorPenaltyApply');
    try {
        stake.onFirstCall().returns(b4a.alloc(1));
        withdraw.onFirstCall().returns(b4a.alloc(1));
        await base.append([add, add, remove, remove]);
        await base.update();
        t.ok(stake.calledTwice && withdraw.calledTwice, 'both retries reach the final account update');
        t.ok(commit.calledTwice, 'only the retries change membership');
        t.ok(penalty.calledOnce);
        t.is(penalty.firstCall.args[3], 2, 'both failed preparations are counted');
    } finally {
        stake.restore();
        withdraw.restore();
        commit.restore();
        penalty.restore();
    }
    t.is(base.view.core.length - start, 7);
    for (const payload of [add, remove]) {
        const tx = safeDecodeApplyOperation(payload).rao.tx.toString('hex');
        t.alike((await base.view.get(tx)).value, payload);
    }
});

test('ADD_WRITER and REMOVE_WRITER in one batch see consecutive roles and defer UNWRITABLE', async t => {
    const context = await setupAddWriterScenario(t);
    const { state, base } = context.adminBootstrap;
    const writer = selectWriterPeer(context);
    const writerKey = writer.base.local.key;
    const add = await buildAddWriterPayload(context);
    const remove = await buildRemoveWriterPayload(context);
    const start = base.view.core.length;
    const events = [];
    state.on(CustomEventType.UNWRITABLE, key => events.push(key));
    const apply = sinon.spy(state, '_applyNodes');
    const commit = sinon.spy(state, '_commitPreparedOperation');
    try {
        await base.append([add, remove]);
        await base.update();
        t.ok(apply.calledOnce, 'one batch');
        t.ok(commit.calledTwice, 'one plan for each node');
        const added = commit.firstCall.args[0];
        const removed = commit.secondCall.args[0];
        t.alike(added[0], { type: ChangeType.ADD_WRITER, key: writerKey, isIndexer: false });
        t.alike(removed[0], { type: ChangeType.REMOVE_WRITER, key: writerKey });
        t.is(removed[4].type, ChangeType.QUEUE_EVENT);
    } finally {
        apply.restore();
        commit.restore();
    }

    const length = base.view.core.length;
    t.is(length - start, 7, 'four puts to add the writer and three to remove it');
    t.ok((await base.system.get(writerKey)).isRemoved);
    t.absent(nodeEntryUtils.decode((await base.view.get(writer.wallet.address)).value).isWriter);
    // This harness binds the apply handler to a separate base, so drive signed updates explicitly.
    await state.handleViewUpdate(length - 1, base.view);
    t.alike(events, [], 'the writer is not notified while the view is unsigned');
    await state.handleViewUpdate(length, base.view);
    await state.handleViewUpdate(length, base.view);
    t.alike(events, [tracCryptoApi.address.decodeSafe(writer.wallet.address)], 'one event after confirmation');

    await context.sync();
    t.alike(await writer.base.view.core.treeHash(), await base.view.core.treeHash());
    t.alike(await writer.base.system.core.treeHash(), await base.system.core.treeHash());
});

for (const operation of ['ADD_WRITER', 'REMOVE_WRITER', 'ADD_INDEXER', 'BAN_VALIDATOR']) {
    const ban = operation === 'BAN_VALIDATOR';
    const remove = operation === 'REMOVE_WRITER' || ban;
    const promote = operation === 'ADD_INDEXER';
    test(`${operation} rolls back membership and view on an apply error across restart`, async t => {
        const dir = await t.tmp();
        const options = { storage: () => dir };
        const [store] = await createStores(1, t, options);
        const [readerStore] = await createStores(1, t, { offset: 1 });
        const writerKey = await Autobase.getLocalKey(readerStore);
        const wallet = await createWallet();
        const reader = await createWallet();
        const state = await openState(t, wallet, store);
        const { base } = state;
        const context = { adminBootstrap: { base, state, wallet } };
        await base.append(null);
        await base.update();
        await state.append(await buildAddAdminRequesterPayload(context));
        await initializeBalances(context, [[reader.address, $TNK(10n)]]);
        await whitelistAddress(context, reader.address);
        const request = { readerPeer: { wallet: reader }, writerKeyBuffer: writerKey };
        const add = await buildAddWriterPayload(context, request);
        if (remove || promote) await state.append(add);
        let payload = add;
        if (operation === 'REMOVE_WRITER') payload = await buildRemoveWriterPayload(context, request);
        if (promote) payload = await buildAddIndexerPayload(context, { writerPeer: request.readerPeer });
        if (ban) payload = await buildBanValidatorPayload(context, { validatorPeer: request.readerPeer });
        const op = safeDecodeApplyOperation(payload);
        const tx = (op.aco ?? op.rao).tx.toString('hex');
        const before = await checkpoint(state);
        const error = new Error('injected apply failure');
        const enqueue = sinon.spy(state._stateEventQueue, 'enqueue');
        const onError = sinon.spy();
        base.on('error', onError);
        const applyNodes = state._applyNodes.bind(state);
        let staged = false;
        state._applyNodes = async (nodes, view, host, batch, events) => {
            if (promote) {
                // Abort between removing the writer and re-adding it as an indexer.
                host.addWriter = async () => {
                    staged = (await host.system.get(writerKey)).isRemoved;
                    throw error;
                };
                return applyNodes(nodes, view, host, batch, events);
            }
            const failAt = remove ? 'flush' : 'put';
            const original = batch[failAt].bind(batch);
            batch[failAt] = async (...args) => {
                await original(...args);
                const member = await host.system.get(writerKey);
                staged = member?.isRemoved === remove;
                if (remove) staged = staged && !!(await view.get(tx));
                throw error;
            };
            return applyNodes(nodes, view, host, batch, events);
        };

        // Autobase reports apply errors on the base and may also reject append.
        try {
            await base.append(payload);
            await base.update();
        } catch (err) {
            if (err !== error && err.message !== 'Autobase is closing') throw err;
        }
        t.ok(staged, 'the membership change was visible inside apply');
        t.ok(onError.calledWith(error), 'Autobase received the exception');
        t.absent(enqueue.called, 'no event queued for the failed batch');
        await state.close();
        await store.close();

        const [reopenedStore] = await createStores(1, t, options);
        const reopened = await openState(t, wallet, reopenedStore);
        t.alike(await checkpoint(reopened), before, 'writer length and both roots survived unchanged');
        t.is(await reopened.base.view.get(tx), null);
        await reopened.append(payload);
        const member = await reopened.base.system.get(writerKey);
        t.is(member.isRemoved, remove, 'retry changes membership');
        t.is(member.isIndexer, promote);
        const account = nodeEntryUtils.decode((await reopened.base.view.get(reader.address)).value);
        t.is(account.isWriter, !remove, 'retry updates the account');
        t.is(account.isIndexer, promote);
        t.is(account.isWhitelisted, !ban);
        t.alike((await reopened.base.view.get(tx)).value, payload);
    });
}
