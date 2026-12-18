import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import { BALANCE_ZERO } from '../../../../../src/core/state/utils/balance.js';
import nodeEntryUtils from '../../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { prepareOperation } from '../common/prepareOperation.js';
import { buildTxOperationPayload, setupTxOperationScenario } from './txOperationScenarioHelpers.js';

export default function txOperationTransferFeeGuards() {
    test('TX ignores an unfunded requester without preparing any fees', async t => {
        const context = await setupTxOperationScenario(t);
        const { validatorPeer, broadcasterPeer } = context.txOperation;
        const payload = await buildTxOperationPayload(context);
        const address = broadcasterPeer.wallet.address;
        const entry = b4a.from((await validatorPeer.base.view.get(address)).value);
        const overrides = new Map([[address, nodeEntryUtils.setBalance(entry, BALANCE_ZERO.value)]]);
        t.alike(await prepareOperation(validatorPeer, payload, overrides), {
            status: Status.IGNORE, changes: [], reason: 'Fee transfer operation skipped.'
        });
    });

    for (const [field, invalid, reason] of [
        [null, null, 'Fee transfer operation failed completely.'],
        ['requesterEntry', null, 'Failed to process requester fee deduction.'],
        ['validatorEntry', null, 'Failed to process validator fee reward.'],
        ['subnetworkCreatorEntry', b4a.alloc(1), 'Failed to process subnetwork creator fee reward.']
    ]) {
        test(`TX discards all writes for an invalid ${field ?? 'fee result'}`, async t => {
            const context = await setupTxOperationScenario(t);
            const { validatorPeer } = context.txOperation;
            const { state } = validatorPeer;
            const payload = await buildTxOperationPayload(context);
            const original = state._transferFeeTxOperation.bind(state);
            const fees = sinon.stub(state, '_transferFeeTxOperation').callsFake(async (...args) => {
                if (field === null) return null;
                return { ...await original(...args), [field]: invalid };
            });
            try {
                t.alike(await prepareOperation(validatorPeer, payload), { status: Status.FAILURE, changes: [], reason });
            } finally {
                fees.restore();
            }
        });
    }
}
