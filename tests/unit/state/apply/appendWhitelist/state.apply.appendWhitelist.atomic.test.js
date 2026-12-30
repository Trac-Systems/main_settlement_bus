import { test } from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import State from '../../../../../src/core/state/State.js';
import { applyDispatcher } from '../../../../../src/core/state/contracts/ApplyDispatcher.js';
import { ChangeType, putChange } from '../../../../../src/core/state/contracts/ApplyChanges.js';
import { sharedApply } from '../../../../../src/core/state/contracts/SharedApply.js';
import { handleApplyAppendWhitelistOperation } from '../../../../../src/core/state/contracts/admin/handleApplyAppendWhitelistOperation.js';
import StateValidationSchema from '../../../../../src/core/state/validators/StateValidationSchema.js';
import { EntryType, UINT32_MAX } from '../../../../../src/utils/constants.js';
import { uint32ToBuffer } from '../../../../../src/utils/buffer.js';
import { safeDecodeApplyOperation, safeEncodeApplyOperation } from '../../../../../src/codecs/apply/applyOperationCodec.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { BALANCE_FEE, toBalance, toTerm } from '../../../../../src/core/state/utils/balance.js';
import nodeEntryUtils, { ZERO_BALANCE } from '../../../../../src/core/state/utils/nodeEntry.js';
import { createWallet } from '../../../../helpers/autobaseTestHelpers.js';
import { config, overrideConfig } from '../../../../helpers/config.js';
import { setupStateNetwork } from '../../../../helpers/StateNetworkFactory.js';
import { createStateApi } from '../../api/stateApiTestHelpers.js';
import { buildAddAdminRequesterPayload } from '../addAdmin/addAdminScenarioHelpers.js';
import { buildBalanceInitializationPayload } from '../balanceInitialization/balanceInitializationScenarioHelpers.js';
import { buildDisableInitializationPayload } from '../disableInitialization/disableInitializationScenarioHelpers.js';
import { buildSetGenesisEpochPayload } from '../setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import {
    assertReaderWhitelisted, buildAppendWhitelistPayload, buildAppendWhitelistPayloadWithTxValidity, buildBanWriterPayload
} from './appendWhitelistScenarioHelpers.js';

async function createNetwork(t, { nodes = 1, stateClass = State } = {}) {
    const context = await setupStateNetwork({
        nodes,
        stateClass,
        useStateBase: true,
        stateOptions: { enableErrorApplyLogs: false, enableTxApplyLogs: false }
    });
    t.teardown(() => context.teardown());
    return context;
}

async function setupPaidWhitelist(t, fundedReader = null) {
    const context = await createNetwork(t);
    const { state } = context.adminBootstrap;
    await state.append(await buildAddAdminRequesterPayload(context));
    if (fundedReader !== null) {
        await state.append(await buildBalanceInitializationPayload(context, fundedReader, toTerm(75n)));
    }
    await state.append(await buildDisableInitializationPayload(context));
    return context;
}

function transactionKey(payload) {
    return safeDecodeApplyOperation(payload).aco.tx.toString('hex');
}

async function setupWhitelistApi(t) {
    const context = await setupPaidWhitelist(t);
    const { base: source, wallet } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const { state, base, view, unsigned } = createStateApi();
    state._config = config;
    state._stateValidationSchema = new StateValidationSchema(config);
    base.local.key = source.local.key;
    base.system.indexers = source.system.indexers;
    base.append = sinon.stub().resolves(42);
    for (const key of [EntryType.ADMIN, EntryType.INITIALIZATION, wallet.address, EntryType.LICENSE_COUNT]) {
        unsigned.set(key, (await source.view.get(key)).value);
    }
    return { context, wallet, reader, payload, state, base, view, unsigned };
}

test('StateApi preflights a paid whitelist operation without any apply mixins', async t => {
    const { state, base, view, unsigned, wallet, payload } = await setupWhitelistApi(t);
    const adminBefore = b4a.from(unsigned.get(wallet.address));

    t.is(await state.appendWhitelist(payload), 42);
    t.ok(base.append.calledOnceWithExactly(payload));
    t.ok(view.snapshot.firstCall.returnValue.close.calledOnce);
    t.absent(view.get.called, 'preflight reads only the snapshot');
    t.alike(unsigned.get(wallet.address), adminBefore, 'the fee does not mutate the snapshot');

    unsigned.set(EntryType.LICENSE_COUNT, null);
    await t.exception(() => state.appendWhitelist(payload), /Invalid whitelist entry/);
    t.ok(view.snapshot.secondCall.returnValue.close.calledOnce);
    t.ok(base.append.calledOnce, 'a malformed counter blocks publication');
    t.alike(unsigned.get(wallet.address), adminBefore, 'failed preflight leaves the admin entry intact');

    unsigned.set(EntryType.EPOCH_CURRENT, b4a.alloc(1));
    await t.exception(() => state.appendWhitelist(payload), /Invalid TXV window/);
    t.ok(view.snapshot.lastCall.returnValue.close.calledOnce);
    t.ok(base.append.calledOnce, 'an invalid TXV window blocks publication');
});

test('Whitelist reads return null for missing keys and a copy for stored buffers', async t => {
    const WhitelistApply = handleApplyAppendWhitelistOperation(sharedApply(class {}));
    const contract = new WhitelistApply();
    const key = EntryType.LICENSE_INDEX + 2;
    const batch = { get: sinon.stub() };

    batch.get.resolves(null);
    t.is(await contract._getEntryApply(key, batch), null);
    const original = b4a.from((await createWallet()).address, 'ascii');
    batch.get.resolves({ value: original });
    const entry = await contract._getEntryApply(key, batch);
    t.alike(entry, original);
    t.not(entry, original, 'the contract receives a private copy');
});

test('A missing counter starts at one only when the license slot is free', async t => {
    const { context, state, base, view, unsigned, payload } = await setupWhitelistApi(t);
    const contract = context.adminBootstrap.state;
    const node = { from: { key: base.local.key }, value: payload };
    const batch = { get: view.get, put: sinon.stub().resolves() };
    const prepare = () => contract._handleApplyAppendWhitelistOperation(
        safeDecodeApplyOperation(payload), view, base, node, batch
    );

    unsigned.delete(EntryType.LICENSE_COUNT);
    await state._preflightWhitelist(payload);
    const initial = await prepare();
    t.is(initial.status, Status.SUCCESS);
    t.alike(initial.changes[1], putChange(EntryType.LICENSE_COUNT, uint32ToBuffer(1)));

    const firstLicense = EntryType.LICENSE_INDEX + 1;
    unsigned.set(firstLicense, (await context.adminBootstrap.base.view.get(firstLicense)).value);
    await t.exception(() => state.appendWhitelist(payload), /License index already occupied/);
    const conflict = await prepare();
    t.is(conflict.status, Status.FAILURE);
    t.is(conflict.reason, 'License index already occupied.');
    t.alike(conflict.changes, []);
    t.absent(base.append.called);
    t.absent(batch.put.called);
});

test('Local preflight blocks publication if a snapshot entry has no buffer', async t => {
    const { state, base, unsigned, wallet, reader, payload } = await setupWhitelistApi(t);
    const entries = new Map(unsigned);
    for (const key of [
        EntryType.ADMIN, transactionKey(payload), reader.address, EntryType.INITIALIZATION,
        wallet.address, EntryType.LICENSE_COUNT, EntryType.LICENSE_INDEX + 2
    ]) {
        unsigned.set(key, null);
        await t.exception(() => state.appendWhitelist(payload), /Invalid whitelist entry/);
        if (entries.has(key)) unsigned.set(key, entries.get(key));
        else unsigned.delete(key);
    }
    t.absent(base.append.called);
});

test('Both peers keep applying operations after a replay and a license conflict', async t => {
    const occupied = EntryType.LICENSE_INDEX + 4;
    const owner = b4a.from((await createWallet()).address, 'ascii');
    // Both peers start with the same occupied license slot.
    class SeededState extends State {
        async _applyNodes(nodes, view, base, batch, events) {
            if (view.core.length === 0) {
                await batch.put(occupied, owner);
            }
            return super._applyNodes(nodes, view, base, batch, events);
        }
    }

    const context = await createNetwork(t, { nodes: 2, stateClass: SeededState });
    const { state, base, wallet } = context.adminBootstrap;
    const { view } = base;
    const replica = context.peers[1].base;
    const banned = await createWallet();
    const first = await createWallet();
    const rejected = await createWallet();
    await state.append(await buildAddAdminRequesterPayload(context));
    await state.append(await buildDisableInitializationPayload(context));
    const original = await buildAppendWhitelistPayload(context, banned.address);
    await state.append(original);
    await state.append(await buildBanWriterPayload(context, banned.address));
    await context.sync();

    const allocate = await buildAppendWhitelistPayload(context, first.address);
    const conflict = await buildAppendWhitelistPayload(context, rejected.address);
    const unban = await buildAppendWhitelistPayload(context, banned.address);
    const receipt = await view.get(transactionKey(original));
    const before = nodeEntryUtils.decode((await view.get(wallet.address)).value);
    const start = view.core.length;
    const penalty = sinon.spy(state, '_validatorPenaltyApply');
    try {
        await state.append([original, allocate, conflict, unban]);
        t.ok(penalty.calledOnce);
        t.is(penalty.firstCall.args[3], 2, 'both failures counted in the same batch');
    } finally {
        penalty.restore();
    }

    await context.sync();
    t.alike(await replica.view.core.treeHash(), await view.core.treeHash());
    t.alike(await replica.system.core.treeHash(), await base.system.core.treeHash());
    const after = nodeEntryUtils.decode((await view.get(wallet.address)).value);
    t.alike(after.balance, toBalance(before.balance).sub(BALANCE_FEE).sub(BALANCE_FEE).value);
    t.is(view.core.length - start, 8, 'five writes for allocation and three for unban');
    t.alike((await view.get(occupied)).value, owner, 'existing license owner preserved');
    t.alike(await view.get(transactionKey(original)), receipt, 'replay leaves the original receipt intact');
    t.is(await view.get(rejected.address), null);
    t.is(await view.get(transactionKey(conflict)), null);
    t.alike((await view.get(transactionKey(allocate))).value, allocate);
    t.alike((await view.get(transactionKey(unban))).value, unban);
    const allocated = await assertReaderWhitelisted(t, base, first.address, { expectedLicenseCount: 3 });
    const restored = await assertReaderWhitelisted(t, base, banned.address, { expectedLicenseCount: 3 });
    t.is(allocated.licenseId, 3);
    t.is(restored.licenseId, 2, 'the unban reuses its license despite the conflict');

    await state.append(await buildBanWriterPayload(context, first.address));
    await context.sync();
    t.is(nodeEntryUtils.decode((await replica.view.get(first.address)).value).isWhitelisted, false);
    t.alike(await replica.view.core.treeHash(), await view.core.treeHash());
    t.alike(await replica.system.core.treeHash(), await base.system.core.treeHash());
});

test('Whitelist preflight and the contract independently reject the same invalid operations', async t => {
    const { context, state, base, view, unsigned, wallet, reader, payload } = await setupWhitelistApi(t);
    const contract = context.adminBootstrap.state;

    async function checkRejection(value, reason) {
        await t.exception(() => state.appendWhitelist(value), /failed preflight/, reason);
        t.ok(view.snapshot.lastCall.returnValue.close.calledOnce, 'the snapshot was closed');

        const node = { from: { key: base.local.key }, value };
        const op = safeDecodeApplyOperation(value);
        const batch = { get: view.get, put: sinon.stub().resolves() };
        const { status } = await contract._handleApplyAppendWhitelistOperation(op, view, base, node, batch);
        t.is(status, Status.FAILURE, reason);
        t.absent(batch.put.called, 'no partial writes');
    }

    const otherAdmin = { wallet: await createWallet(), base };
    const foreign = await buildAppendWhitelistPayload({ adminBootstrap: otherAdmin }, reader.address);
    await checkRejection(foreign, 'a different wallet signed the request');

    const stale = await buildAppendWhitelistPayloadWithTxValidity(context, b4a.alloc(32, 1), reader.address);
    await checkRejection(stale, 'the signed indexer sequence is stale');

    const invalid = safeDecodeApplyOperation(b4a.from(payload));
    invalid.aco.is[0] ^= 1;
    await checkRejection(safeEncodeApplyOperation(invalid), 'the signature is invalid');

    unsigned.set(transactionKey(payload), payload);
    await checkRejection(payload, 'the transaction was already applied');
    unsigned.delete(transactionKey(payload));

    const account = b4a.from(unsigned.get(wallet.address));
    unsigned.set(wallet.address, nodeEntryUtils.setBalance(account, ZERO_BALANCE));
    await checkRejection(payload, 'the admin cannot pay the fee');
    t.absent(base.append.called, 'no rejected operation was published');
});

test('Whitelist prepare returns ordered changes without touching the batch or StateApi', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base, wallet } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const node = { from: { key: base.local.key }, value: payload };
    const WhitelistApply = handleApplyAppendWhitelistOperation(sharedApply(class {}));
    const contract = new WhitelistApply();
    contract._config = overrideConfig({ enableErrorApplyLogs: false });
    contract._stateValidationSchema = new StateValidationSchema(contract._config);

    const admin = await base.view.get(wallet.address);
    const adminBefore = b4a.from(admin.value);
    const batch = {
        get: key => key === wallet.address ? admin : base.view.get(key),
        put: sinon.stub().resolves()
    };
    const prepare = () => contract._handleApplyAppendWhitelistOperation(
        safeDecodeApplyOperation(payload), base.view, base, node, batch
    );

    t.is(await state.getCurrentEpochUnsigned(), null);
    const result = await prepare();
    t.is(result.status, Status.SUCCESS);
    t.ok(result.changes.every(change => change.type === ChangeType.PUT));
    t.alike(result.changes.map(change => change.key), [
        wallet.address, EntryType.LICENSE_COUNT, EntryType.LICENSE_INDEX + 2, reader.address, transactionKey(payload)
    ]);
    t.alike(admin.value, adminBefore, 'preparing the fee leaves the original account intact');
    t.absent(batch.put.called, 'only the dispatcher can commit the plan');

    const init = sinon.stub(nodeEntryUtils, 'init').returns(b4a.alloc(0));
    try {
        const failure = await prepare();
        t.alike(failure, {
            status: Status.FAILURE,
            changes: [],
            reason: 'Failed to prepare whitelisted node entry.'
        });
        t.alike(admin.value, adminBefore, 'a late failure leaves the original account intact');
        t.absent(batch.put.called, 'no partial writes before genesis');
    } finally {
        init.restore();
    }
});

test('Whitelist commit stops at the first failed put and propagates the error', async t => {
    const Dispatcher = applyDispatcher(class {});
    const dispatcher = new Dispatcher();
    const batch = { put: sinon.stub().resolves() };
    const writes = [
        [EntryType.LICENSE_COUNT, uint32ToBuffer(2)],
        [EntryType.LICENSE_INDEX + 2, b4a.from('reader')],
        ['reader', b4a.from('account')]
    ];
    const changes = writes.map(([key, value]) => putChange(key, value));
    batch.put.onSecondCall().rejects(new Error('test write failure'));

    await t.exception(() => dispatcher._commitPreparedOperation(changes, batch), /test write failure/);
    t.alike(batch.put.args, writes.slice(0, 2));
});

test('A failed setLicense rejects an existing account before the first whitelist write', async t => {
    const reader = await createWallet();
    const next = await createWallet();
    const context = await setupPaidWhitelist(t, reader.address);
    const { state, base, wallet } = context.adminBootstrap;
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const nextPayload = await buildAppendWhitelistPayload(context, next.address);
    const readerBefore = b4a.from((await base.view.get(reader.address)).value);
    const adminBefore = nodeEntryUtils.decode((await base.view.get(wallet.address)).value);
    const start = base.view.core.length;
    const node = { from: { key: base.local.key }, value: payload };
    const batch = { get: key => base.view.get(key), put: sinon.stub().resolves() };
    const setLicense = sinon.stub(nodeEntryUtils, 'setLicense').returns(null);
    try {
        const { status } = await state._handleApplyAppendWhitelistOperation(
            safeDecodeApplyOperation(payload), base.view, base, node, batch
        );
        t.ok(setLicense.calledOnce);
        t.is(status, Status.FAILURE);
        t.absent(batch.put.called, 'no fee, license, account or receipt was written');

        await state.append([payload, nextPayload]);
    } finally {
        setLicense.restore();
    }

    t.alike((await base.view.get(reader.address)).value, readerBefore, 'the funded account is unchanged');
    t.is(await base.view.get(transactionKey(payload)), null);
    t.is(base.view.core.length - start, 5, 'only the next operation wrote entries');
    const adminAfter = nodeEntryUtils.decode((await base.view.get(wallet.address)).value);
    t.alike(adminAfter.balance, toBalance(adminBefore.balance).sub(BALANCE_FEE).value);
    const whitelisted = await assertReaderWhitelisted(t, base, next.address, { expectedLicenseCount: 2 });
    t.is(whitelisted.licenseId, 2, 'the failed operation did not consume a license');
});

test('Whitelist checks the counter only when allocating a new license', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base, wallet } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);

    async function applyWithCount(value, count) {
        const node = { from: { key: base.local.key }, value };
        const batch = {
            async get(key) {
                if (key === EntryType.LICENSE_COUNT) return { value: count };
                return base.view.get(key);
            },
            put: sinon.stub().resolves()
        };
        const result = await state._handleApplyAppendWhitelistOperation(
            safeDecodeApplyOperation(value), base.view, base, node, batch
        );
        t.absent(batch.put.called, 'the handler only prepares changes');
        return result;
    }

    for (const count of [b4a.alloc(3), b4a.alloc(5), uint32ToBuffer(UINT32_MAX)]) {
        const { status, changes } = await applyWithCount(payload, count);
        t.is(status, Status.FAILURE);
        t.alike(changes, [], 'an invalid or exhausted counter leaves the batch untouched');
    }

    const last = await applyWithCount(payload, uint32ToBuffer(UINT32_MAX - 1));
    t.is(last.status, Status.SUCCESS);
    t.alike(last.changes[1], putChange(EntryType.LICENSE_COUNT, uint32ToBuffer(UINT32_MAX)));
    t.is(last.changes[2].key, EntryType.LICENSE_INDEX + UINT32_MAX);

    await state.append(payload);
    await state.append(await buildBanWriterPayload(context, reader.address));
    const unban = await buildAppendWhitelistPayload(context, reader.address);
    const result = await applyWithCount(unban, uint32ToBuffer(UINT32_MAX));
    t.is(result.status, Status.SUCCESS);
    t.alike(result.changes.map(change => change.key), [wallet.address, reader.address, transactionKey(unban)]);
    t.alike(nodeEntryUtils.decode(result.changes[1].value).license, uint32ToBuffer(2));
});

test('State.apply writes whitelist entries in order for new, funded and previously banned readers', async t => {
    const context = await createNetwork(t);
    const { state, base, wallet } = context.adminBootstrap;
    const reader = await createWallet();
    const funded = await createWallet();

    async function checkWrites(address, expectedKeys) {
        const payload = await buildAppendWhitelistPayload(context, address);
        const start = base.view.core.length;
        await state.appendWhitelist(payload);

        const keys = [];
        for (let seq = start; seq < base.view.core.length; seq++) {
            keys.push((await base.view.getBySeq(seq)).key);
        }
        t.alike(keys, [...expectedKeys, address, transactionKey(payload)]);
    }

    await state.append(await buildAddAdminRequesterPayload(context));
    await state.append(await buildBalanceInitializationPayload(context, funded.address, toTerm(75n)));
    await checkWrites(reader.address, [EntryType.LICENSE_COUNT, EntryType.LICENSE_INDEX + 2]);
    await state.append(await buildBanWriterPayload(context, reader.address));
    await checkWrites(reader.address, []);
    await state.append(await buildDisableInitializationPayload(context));
    await checkWrites(funded.address, [wallet.address, EntryType.LICENSE_COUNT, EntryType.LICENSE_INDEX + 3]);
});

test('State.apply discards a late whitelist failure between paid operations after genesis', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base, wallet } = context.adminBootstrap;
    await state.append(await buildSetGenesisEpochPayload(context));
    t.is(await state.getCurrentEpochUnsigned(), 0n);
    const first = await createWallet();
    const failed = await createWallet();
    const last = await createWallet();
    const firstPayload = await buildAppendWhitelistPayload(context, first.address);
    const failedPayload = await buildAppendWhitelistPayload(context, failed.address);
    const lastPayload = await buildAppendWhitelistPayload(context, last.address);
    const adminBefore = nodeEntryUtils.decode((await base.view.get(wallet.address)).value);
    const expectedBalance = toBalance(adminBefore.balance).sub(BALANCE_FEE).sub(BALANCE_FEE);
    const start = base.view.core.length;

    const init = sinon.stub(nodeEntryUtils, 'init').callThrough();
    const commit = sinon.spy(state, '_commitPreparedOperation');
    const penalty = sinon.spy(state, '_validatorPenaltyApply');
    init.onSecondCall().returns(b4a.alloc(0));
    try {
        await state.append([firstPayload, failedPayload, lastPayload]);
        t.is(commit.callCount, 2, 'only successful plans are committed');
        t.ok(penalty.calledOnce);
        t.is(penalty.firstCall.args[3], 1);
        t.ok(commit.secondCall.calledBefore(penalty.firstCall), 'penalties follow both successful operations');
    } finally {
        init.restore();
        commit.restore();
        penalty.restore();
    }

    const adminAfter = nodeEntryUtils.decode((await base.view.get(wallet.address)).value);
    t.alike(adminAfter.balance, expectedBalance.value, 'only two fees charged');
    t.is(base.view.core.length - start, 10, 'exactly five writes per successful operation');
    t.is(await base.view.get(failed.address), null, 'no partial reader entry');
    t.is(await base.view.get(transactionKey(failedPayload)), null, 'no replay marker for the rejected operation');
    t.alike((await base.view.get(transactionKey(firstPayload))).value, firstPayload);
    t.alike((await base.view.get(transactionKey(lastPayload))).value, lastPayload);
    const firstEntry = await assertReaderWhitelisted(t, base, first.address, { expectedLicenseCount: 3 });
    const lastEntry = await assertReaderWhitelisted(t, base, last.address, { expectedLicenseCount: 3 });
    t.is(firstEntry.licenseId, 2);
    t.is(lastEntry.licenseId, 3, 'no license gap after a rejected operation');

    await state.appendWhitelist(failedPayload);
    const retry = await assertReaderWhitelisted(t, base, failed.address, { expectedLicenseCount: 4 });
    t.is(retry.licenseId, 4, 'retry can consume the next license');
});

test('State.apply atomic whitelist rechecks a preflighted payload against earlier writes in the batch', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const start = base.view.core.length;
    const handler = sinon.spy(state, '_handleApplyAppendWhitelistOperation');
    try {
        await state._preflightWhitelist(payload);
        t.absent(handler.called, 'preflight does not call the contract');
        t.is(base.view.core.length, start, 'preflight leaves the view untouched');
        await state.append([payload, payload]);

        t.alike((await Promise.all(handler.returnValues)).map(result => result.status), [Status.SUCCESS, Status.FAILURE], 'the second operation sees the replay marker');
        t.is(base.view.core.length - start, 5, 'only one paid operation was committed');
        t.alike((await base.view.get(transactionKey(payload))).value, payload);
    } finally {
        handler.restore();
    }
});

test('A missing indexer sequence rejects only the current whitelist operation', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base } = context.adminBootstrap;
    const rejected = await createWallet();
    const accepted = await createWallet();
    const first = await buildAppendWhitelistPayload(context, rejected.address);
    const next = await buildAppendWhitelistPayload(context, accepted.address);
    const start = base.view.core.length;
    const readIndexers = sinon.stub().returns(base.system.indexers);
    readIndexers.onFirstCall().returns(null);
    const sequence = sinon.stub(base.system, 'indexers').get(readIndexers);
    const handler = sinon.spy(state, '_handleApplyAppendWhitelistOperation');
    try {
        await state.append([first, next]);
        t.alike((await Promise.all(handler.returnValues)).map(result => result.status), [Status.FAILURE, Status.SUCCESS]);
    } finally {
        handler.restore();
        sequence.restore();
    }

    t.is(base.view.core.length - start, 5, 'only the second operation wrote entries');
    t.is(await base.view.get(rejected.address), null);
    t.is(await base.view.get(transactionKey(first)), null);
    t.alike((await base.view.get(transactionKey(next))).value, next);
    await assertReaderWhitelisted(t, base, accepted.address, { expectedLicenseCount: 2 });
});

test('State.apply counts a failed whitelist operation for penalties and skips an ignored one', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const prepare = sinon.stub(state, '_handleApplyAppendWhitelistOperation');
    const commit = sinon.spy(state, '_commitPreparedOperation');
    const penalty = sinon.spy(state, '_validatorPenaltyApply');
    const before = await base.view.core.treeHash();
    try {
        for (const result of [state._failApply('invalid'), state._ignoreApply('ignored')]) {
            prepare.resolves(result);
            await state.append(payload);
            t.absent(commit.called);
            t.alike(await base.view.core.treeHash(), before, 'the admin account stays unchanged');
            t.is(penalty.callCount, 1, 'only FAILURE increments the penalty count');
        }
    } finally {
        prepare.restore();
        commit.restore();
        penalty.restore();
    }
});

test('State.apply closes the whitelist batch without writing on a storage read error', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base } = context.adminBootstrap;
    const reader = await createWallet();
    const payload = await buildAppendWhitelistPayload(context, reader.address);
    const node = { from: { key: base.local.key }, value: payload };
    const batch = base.view.batch();
    const get = sinon.stub(batch, 'get').callThrough();
    get.withArgs(EntryType.LICENSE_COUNT).rejects(new Error('test read failure'));
    const put = sinon.spy(batch, 'put');
    const flush = sinon.spy(batch, 'flush');
    const close = sinon.spy(batch, 'close');

    const apply = () => state.applyHandler([node], { batch: () => batch }, base);
    await t.exception(apply, /test read failure/);
    t.absent(put.called);
    t.absent(flush.called);
    t.ok(close.calledOnce);
});

test('An unexpected prepare exception discards earlier whitelist writes and stops the batch', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base } = context.adminBootstrap;
    const nodes = [];
    for (let i = 0; i < 3; i++) {
        const reader = await createWallet();
        const value = await buildAppendWhitelistPayload(context, reader.address);
        nodes.push({ from: { key: base.local.key }, value });
    }

    const before = await base.view.core.treeHash();
    const batch = base.view.batch();
    const put = sinon.spy(batch, 'put');
    const flush = sinon.spy(batch, 'flush');
    const close = sinon.spy(batch, 'close');
    const prepare = sinon.stub(state, '_handleApplyAppendWhitelistOperation').callThrough();
    const penalty = sinon.spy(state, '_validatorPenaltyApply');
    prepare.onSecondCall().rejects(new Error('unexpected prepare failure'));
    try {
        await t.exception(() => state.applyHandler(nodes, { batch: () => batch }, base), /unexpected prepare failure/);
        t.is(prepare.callCount, 2);
        t.is(put.callCount, 5, 'the first operation was staged');
        t.absent(penalty.called);
        t.absent(flush.called);
        t.ok(close.calledOnce);
        t.alike(await base.view.core.treeHash(), before);
    } finally {
        prepare.restore();
        penalty.restore();
    }
});

test('State.apply discards both whitelist operations on a storage error after any put', async t => {
    const context = await setupPaidWhitelist(t);
    const { state, base, wallet } = context.adminBootstrap;
    const banned = await createWallet();
    const reader = await createWallet();
    await state.append(await buildAppendWhitelistPayload(context, banned.address));
    await state.append(await buildBanWriterPayload(context, banned.address));
    const unban = await buildAppendWhitelistPayload(context, banned.address);
    const whitelist = await buildAppendWhitelistPayload(context, reader.address);
    const nodes = [unban, whitelist].map(value => ({ from: { key: base.local.key }, value }));
    const initialHash = await base.view.core.treeHash();
    const initialLength = base.view.core.length;
    const adminBefore = b4a.from((await base.view.get(wallet.address)).value);

    // Unbanning keeps the existing license (3 puts). A new reader needs 5 puts.
    const totalWrites = 3 + 5;
    for (let failAt = 1; failAt <= totalWrites; failAt++) {
        const batch = base.view.batch();
        const flush = sinon.spy(batch, 'flush');
        const close = sinon.spy(batch, 'close');
        const put = batch.put.bind(batch);
        let writes = 0;
        batch.put = async (key, value) => {
            await put(key, value);
            writes++;
            if (writes === failAt) throw new Error('test write failure');
        };

        const apply = () => state.applyHandler(nodes, { batch: () => batch }, base);
        await t.exception(apply, /test write failure/);
        t.absent(flush.called);
        t.ok(close.calledOnce);
        t.is(base.view.core.length, initialLength);
        t.alike(await base.view.core.treeHash(), initialHash, `no partial commit after put ${failAt}`);
        t.alike((await base.view.get(wallet.address)).value, adminBefore);
        t.is(await base.view.get(transactionKey(unban)), null);
        t.is(await base.view.get(transactionKey(whitelist)), null);
    }

    await state.append([unban, whitelist]);
    t.is(base.view.core.length - initialLength, totalWrites, 'retry commits both operations');
});
