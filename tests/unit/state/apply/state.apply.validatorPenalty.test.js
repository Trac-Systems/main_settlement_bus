import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import { setupRemoveIndexerScenario } from './removeIndexer/removeIndexerScenarioHelpers.js';
import { setupAddIndexerScenario } from './addIndexer/addIndexerScenarioHelpers.js';
import { ChangeType } from '../../../../src/core/state/contracts/ApplyChanges.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { BALANCE_FEE, BALANCE_TO_STAKE, BALANCE_ZERO, toBalance } from '../../../../src/core/state/utils/balance.js';
import { BATCH_SIZE } from '../../../../src/utils/constants.js';

test('Validator penalty leaves an active indexer and its stake intact', async t => {
    const context = await setupRemoveIndexerScenario(t);
    const { state, base } = context.adminBootstrap;
    const { indexerPeer } = context.removeIndexerScenario;
    const batch = base.view.batch();
    const removed = [];
    const applyBase = { system: base.system, removeWriter: async key => removed.push(key) };
    try {
        const { address } = indexerPeer.wallet;
        const before = (await batch.get(address)).value;
        const indexer = nodeEntryUtils.decode(before);
        t.ok(indexer.isIndexer && indexer.isWriter, 'non-admin indexer is active');
        t.alike(indexer.stakedBalance, BALANCE_TO_STAKE.value);
        for (const count of [1, BATCH_SIZE]) {
            t.is(await state._validatorPenaltyApply(indexer.wk, batch, applyBase, count), Status.IGNORE);
            t.is(removed.length, 0, 'does not remove an indexer from Autobase');
            t.alike((await batch.get(address)).value, before, 'preserves role, key, license and both balances');
        }
    } finally {
        await batch.close();
    }
});

test('Validator penalty still downgrades a regular writer and charges the fee', async t => {
    const context = await setupAddIndexerScenario(t);
    const { state, base } = context.adminBootstrap;
    const { writerPeer } = context.addIndexerScenario;
    const batch = base.view.batch();
    const removed = [];
    const applyBase = { system: base.system, removeWriter: async key => removed.push(key) };
    try {
        const { address } = writerPeer.wallet;
        const writer = nodeEntryUtils.decode((await batch.get(address)).value);
        t.ok(writer.isWriter && !writer.isIndexer);
        const plan = await state._prepareValidatorPenalty(writer.wk, { get: key => batch.get(key) }, 1);
        t.is(plan.status, Status.SUCCESS);
        t.alike(plan.changes[0], { type: ChangeType.REMOVE_WRITER, key: writer.wk });
        t.is(plan.changes[1].type, ChangeType.PUT);
        t.is(plan.changes[1].key, address);
        t.is(plan.changes.length, 2);
        t.is(await state._validatorPenaltyApply(writer.wk, batch, applyBase, 1), Status.SUCCESS);
        t.alike((await batch.get(address)).value, plan.changes[1].value);
        const after = nodeEntryUtils.decode((await batch.get(address)).value);
        t.alike(removed, [writer.wk]);
        t.ok(after.isWhitelisted && !after.isWriter && !after.isIndexer);
        t.alike(after.stakedBalance, BALANCE_ZERO.value);
        t.alike(after.balance, toBalance(writer.balance).add(BALANCE_TO_STAKE.sub(BALANCE_FEE)).value);
    } finally {
        await batch.close();
    }
});

test('A malformed downgrade cannot remove the writer or stage any part of a penalty', async t => {
    const context = await setupAddIndexerScenario(t);
    const { state, base } = context.adminBootstrap;
    const key = context.addIndexerScenario.writerPeer.base.local.key;
    const readOnly = { get: key => base.view.get(key) };
    const downgrade = sinon.stub(nodeEntryUtils, 'setRole').returns(b4a.alloc(1));
    try {
        for (const count of [1, BATCH_SIZE]) {
            const result = await state._prepareValidatorPenalty(key, readOnly, count);
            t.is(result.status, Status.FAILURE);
            t.alike(result.changes, []);
            t.is(await state._validatorPenaltyApply(key, readOnly, {}, count), Status.FAILURE);
        }
    } finally {
        downgrade.restore();
    }
});

test('An oversized batch consumes the full stake and commits one penalty in order', async t => {
    const context = await setupAddIndexerScenario(t);
    const { state, base } = context.adminBootstrap;
    const { writerPeer } = context.addIndexerScenario;
    const key = writerPeer.base.local.key;
    const address = writerPeer.wallet.address;
    const before = nodeEntryUtils.decode((await base.view.get(address)).value);
    const calls = [];
    const batch = {
        get: key => base.view.get(key),
        async put(key, value) {
            calls.push(['put', key]);
            const after = nodeEntryUtils.decode(value);
            t.alike(after.balance, before.balance);
            t.alike(after.stakedBalance, BALANCE_ZERO.value);
            t.ok(after.isWhitelisted && !after.isWriter && !after.isIndexer);
        },
        async flush() { calls.push('flush'); },
        async close() { calls.push('close'); }
    };
    const nodes = Array.from({ length: BATCH_SIZE + 1 }, () => ({ from: { key } }));
    await state.applyHandler(nodes, { batch: () => batch }, {
        async removeWriter(key) { calls.push(['remove', key]); }
    });
    t.alike(calls, [['remove', key], ['put', address], 'flush', 'close']);
});
