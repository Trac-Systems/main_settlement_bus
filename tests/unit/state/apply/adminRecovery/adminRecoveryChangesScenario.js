import b4a from 'b4a';
import { test } from 'brittle';
import sinon from 'sinon';
import { safeDecodeApplyOperation } from '../../../../../src/codecs/apply/applyOperationCodec.js';
import { ChangeType, putChange } from '../../../../../src/core/state/contracts/ApplyChanges.js';
import { BALANCE_FEE, BALANCE_ZERO, PERCENT_75, toBalance } from '../../../../../src/core/state/utils/balance.js';
import nodeEntryUtils from '../../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { EntryType } from '../../../../../src/utils/constants.js';
import { deriveIndexerSequenceState } from '../../../../helpers/autobaseTestHelpers.js';
import { setupAdminRecoveryScenario, buildAdminRecoveryPayloadWithTxValidity } from './adminRecoveryScenarioHelpers.js';

async function setupRecovery(t, { singleIndexer = false } = {}) {
    const context = await setupAdminRecoveryScenario(t);
    const { adminPeer, validatorPeer1, oldAdminWriterKey, newAdminWriterKey } = context.adminRecovery;
    const { base, state } = validatorPeer1;
    const host = { system: singleIndexer ? { indexers: [{ key: oldAdminWriterKey }] } : base.system };
    const value = await buildAdminRecoveryPayloadWithTxValidity(context, await deriveIndexerSequenceState(host));
    const op = safeDecodeApplyOperation(value);
    const node = { value, from: { key: base.local.key } };
    const prepare = (overrideKey, overrideValue) => {
        const readOnly = {
            get: async key => key === overrideKey ? { value: overrideValue } : base.view.get(key)
        };
        return state._handleApplyAdminRecoveryOperation(op, readOnly, host, node, readOnly);
    };
    return {
        prepare, base, state, op, value, oldAdminWriterKey, newAdminWriterKey,
        admin: adminPeer.wallet.address, validator: validatorPeer1.wallet.address
    };
}

export default function adminRecoveryChangesScenario() {
    test('ADMIN_RECOVERY prepares the indexer swap, fee, reward and receipt in order', async t => {
        const { prepare, base, op, value, oldAdminWriterKey, newAdminWriterKey, admin, validator } = await setupRecovery(t);
        const adminEntry = b4a.from((await base.view.get(admin)).value);
        const validatorEntry = b4a.from((await base.view.get(validator)).value);
        const adminBalance = toBalance(nodeEntryUtils.decode(adminEntry).balance);
        const validatorBalance = toBalance(nodeEntryUtils.decode(validatorEntry).balance);
        nodeEntryUtils.setWritingKey(adminEntry, newAdminWriterKey);
        nodeEntryUtils.setBalance(adminEntry, adminBalance.sub(BALANCE_FEE).value);
        nodeEntryUtils.setBalance(validatorEntry, validatorBalance.add(BALANCE_FEE.percentage(PERCENT_75)).value);

        const result = await prepare();
        t.is(result.status, Status.SUCCESS);
        t.alike(result.changes, [
            { type: ChangeType.REMOVE_WRITER, key: oldAdminWriterKey },
            { type: ChangeType.ADD_WRITER, key: newAdminWriterKey, isIndexer: true },
            putChange(EntryType.WRITER_ADDRESS + newAdminWriterKey.toString('hex'), op.address),
            putChange(EntryType.ADMIN, b4a.concat([op.address, newAdminWriterKey])),
            putChange(admin, adminEntry),
            putChange(validator, validatorEntry),
            putChange(op.rao.tx.toString('hex'), value)
        ]);
    });

    test('ADMIN_RECOVERY rejects a replay but ignores an insufficient admin balance', async t => {
        const { prepare, base, op, value, admin } = await setupRecovery(t);
        const replay = await prepare(op.rao.tx.toString('hex'), value);
        t.alike(replay, { status: Status.FAILURE, changes: [], reason: 'Operation has already been applied.' });

        const adminEntry = b4a.from((await base.view.get(admin)).value);
        const unfunded = await prepare(admin, nodeEntryUtils.setBalance(adminEntry, BALANCE_ZERO.value));
        t.alike(unfunded, { status: Status.IGNORE, changes: [], reason: 'Insufficient admin balance.' });
    });

    test('ADMIN_RECOVERY discards the entire plan if either balance update fails', async t => {
        const { prepare } = await setupRecovery(t);
        for (const [call, invalidEntry, reason] of [
            [0, null, 'Failed to update admin balance.'],
            [1, b4a.alloc(1), 'Failed to update validator balance.']
        ]) {
            const update = sinon.stub(Object.getPrototypeOf(BALANCE_FEE), 'update').callThrough();
            try {
                update.onCall(call).returns(invalidEntry);
                t.alike(await prepare(), { status: Status.FAILURE, changes: [], reason });
            } finally {
                update.restore();
            }
        }
    });

    test('ADMIN_RECOVERY rejects a failed indexer lookup before changing membership', async t => {
        const { prepare, state, newAdminWriterKey } = await setupRecovery(t);
        const lookup = sinon.stub(state, '_isWriterKeyInIndexerListApply').callThrough();
        try {
            lookup.withArgs(newAdminWriterKey).resolves(null);
            t.alike(await prepare(), { status: Status.FAILURE, changes: [], reason: 'Failed to verify indexer list.' });
        } finally {
            lookup.restore();
        }
    });

    test('ADMIN_RECOVERY rejects removal of the last indexer before changing membership', async t => {
        const { prepare } = await setupRecovery(t, { singleIndexer: true });
        t.alike(await prepare(), { status: Status.FAILURE, changes: [], reason: 'Cannot remove the last indexer.' });
    });
}
