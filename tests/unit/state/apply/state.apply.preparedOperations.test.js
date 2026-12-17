import test from 'brittle';
import { safeDecodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { EntryType } from '../../../../src/utils/constants.js';
import { assertPreparedWrites, prepareOperation } from './common/prepareOperation.js';
import { setupBalanceInitializationScenario, buildBalanceInitializationPayload } from './balanceInitialization/balanceInitializationScenarioHelpers.js';
import { buildDisableInitializationPayload } from './disableInitialization/disableInitializationScenarioHelpers.js';

test('Balance initialization observes a disable earlier in the same batch', async t => {
    const context = await setupBalanceInitializationScenario(t);
    const admin = context.adminBootstrap;
    const { base } = admin;
    const recipient = context.peers[1].wallet.address;
    const initialize = await buildBalanceInitializationPayload(context, recipient, $TNK(5n));
    const disable = await buildDisableInitializationPayload(context);
    const rejected = await buildBalanceInitializationPayload(context, recipient, $TNK(8n));
    await assertPreparedWrites(t, admin, initialize, [recipient, safeDecodeApplyOperation(initialize).bio.tx.toString('hex')]);
    await assertPreparedWrites(t, admin, disable, [EntryType.INITIALIZATION, safeDecodeApplyOperation(disable).cao.tx.toString('hex')]);

    const start = base.view.core.length;
    await base.append([initialize, disable, rejected]);
    await base.update();
    t.is(base.view.core.length - start, 4);
    t.alike(nodeEntryUtils.decode((await base.view.get(recipient)).value).balance, $TNK(5n));
    t.is(await base.view.get(safeDecodeApplyOperation(rejected).bio.tx.toString('hex')), null);
    t.alike(await prepareOperation(admin, rejected), {
        status: Status.FAILURE, changes: [], reason: 'Balance initialization is disabled.'
    });
});
