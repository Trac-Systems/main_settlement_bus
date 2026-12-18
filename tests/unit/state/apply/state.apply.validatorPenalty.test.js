import test from 'brittle';
import { setupRemoveIndexerScenario } from './removeIndexer/removeIndexerScenarioHelpers.js';
import { setupAddIndexerScenario } from './addIndexer/addIndexerScenarioHelpers.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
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
            await state._validatorPenaltyApply(indexer.wk, batch, applyBase, count);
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
        await state._validatorPenaltyApply(writer.wk, batch, applyBase, 1);
        const after = nodeEntryUtils.decode((await batch.get(address)).value);
        t.alike(removed, [writer.wk]);
        t.ok(after.isWhitelisted && !after.isWriter && !after.isIndexer);
        t.alike(after.stakedBalance, BALANCE_ZERO.value);
        t.alike(after.balance, toBalance(writer.balance).add(BALANCE_TO_STAKE.sub(BALANCE_FEE)).value);
    } finally {
        await batch.close();
    }
});
