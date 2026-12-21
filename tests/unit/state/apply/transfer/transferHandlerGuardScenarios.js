import test from 'brittle';
import sinon from 'sinon';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { prepareOperation } from '../common/prepareOperation.js';
import { setupTransferScenario, buildTransferPayload } from './transferScenarioHelpers.js';

export default function transferHandlerGuardScenarios() {
    for (const [field, reason] of [
        ['senderEntry', 'Invalid sender entry.'],
        ['validatorEntry', 'Invalid validator entry.'],
        ['recipientEntry', 'Invalid recipient entry.']
    ]) {
        test(`TRANSFER discards every write when the result lacks ${field}`, async t => {
            const context = await setupTransferScenario(t);
            const { validatorPeer } = context.transferScenario;
            const { state } = validatorPeer;
            const payload = await buildTransferPayload(context);
            const original = state._transfer.bind(state);
            const transfer = sinon.stub(state, '_transfer').callsFake(async (...args) => ({
                ...await original(...args), [field]: null
            }));
            try {
                t.alike(await prepareOperation(validatorPeer, payload), { status: Status.FAILURE, changes: [], reason });
            } finally {
                transfer.restore();
            }
        });
    }
}
