import { test } from 'brittle';
import tracCryptoApi from 'trac-crypto-api';
import { safeDecodeApplyOperation } from '../../../../../src/codecs/apply/applyOperationCodec.js';
import { ChangeType, putChange } from '../../../../../src/core/state/contracts/ApplyChanges.js';
import { Status } from '../../../../../src/core/state/utils/transaction.js';
import { CustomEventType } from '../../../../../src/utils/constants.js';
import { setupBanValidatorScenario, buildBanValidatorPayload } from './banValidatorScenarioHelpers.js';

export default function banValidatorChangesScenario() {
    for (const isWriter of [true, false]) {
        const role = isWriter ? 'writer' : 'whitelisted reader';
        test(`BAN_VALIDATOR prepares an ordered plan for a ${role} and defers UNWRITABLE`, async t => {
            const context = await setupBanValidatorScenario(t, { promoteToWriter: isWriter });
            const { base, state, wallet } = context.adminBootstrap;
            const { validatorPeer } = context.banValidatorScenario;
            const address = validatorPeer.wallet.address;
            const publicKey = tracCryptoApi.address.decodeSafe(address);
            const value = await buildBanValidatorPayload(context);
            const op = safeDecodeApplyOperation(value);
            const tx = op.aco.tx.toString('hex');
            const node = { value, from: { key: base.local.key } };
            const readOnly = { get: key => base.view.get(key) };
            const events = [];
            state.on(CustomEventType.UNWRITABLE, key => events.push(key));

            const result = await state._handleApplyBanValidatorOperation(op, readOnly, { system: base.system }, node, readOnly);
            t.is(result.status, Status.SUCCESS);
            const { changes } = result;
            t.is(changes.length, isWriter ? 5 : 4);
            if (isWriter) {
                t.alike(changes[0], { type: ChangeType.REMOVE_WRITER, key: validatorPeer.base.local.key });
            }
            const writes = changes.slice(-4, -1);
            t.ok(writes.every(change => change.type === ChangeType.PUT));
            t.alike(writes.map(change => change.key), [address, wallet.address, tx]);
            t.alike(writes[2], putChange(tx, value));
            t.alike(changes.at(-1), {
                type: ChangeType.QUEUE_EVENT, event: { txHash: tx, type: CustomEventType.UNWRITABLE, args: [publicKey] }
            });
            t.alike(events, [], 'preparing a ban has no external effects');

            const start = base.view.core.length;
            await base.append([value, value]);
            await base.update();
            const length = base.view.core.length;
            t.is(length - start, 3, 'a replay in the same batch does not repeat the ban');
            // This harness binds the handler to a separate base, so drive signed updates explicitly.
            await state.handleViewUpdate(length - 1, base.view);
            t.alike(events, [], 'no event before confirmation');
            await state.handleViewUpdate(length, base.view);
            await state.handleViewUpdate(length, base.view);
            t.alike(events, [publicKey], 'one event for the accepted ban');

            await context.sync();
            t.alike(await validatorPeer.base.view.core.treeHash(), await base.view.core.treeHash());
            t.alike(await validatorPeer.base.system.core.treeHash(), await base.system.core.treeHash());
        });
    }
}
