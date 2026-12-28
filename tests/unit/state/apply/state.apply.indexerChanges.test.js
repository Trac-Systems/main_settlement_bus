import test from 'brittle';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { setupStateNetwork } from '../../../helpers/StateNetworkFactory.js';
import { config } from '../../../helpers/config.js';
import { safeDecodeApplyOperation, safeEncodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { ChangeType, putChange } from '../../../../src/core/state/contracts/ApplyChanges.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { createMessage } from '../../../../src/utils/buffer.js';
import { CustomEventType, EntryType } from '../../../../src/utils/constants.js';
import { buildAddAdminRequesterPayload } from './addAdmin/addAdminScenarioHelpers.js';
import { initializeBalances, whitelistAddress } from './common/commonScenarioHelper.js';
import { buildAddWriterPayload } from './addWriter/addWriterScenarioHelpers.js';
import {
    buildAddIndexerPayload, buildRemoveIndexerPayload, buildRemoveIndexerPayloadWithTxValidity, selectIndexerCandidatePeer
} from './addIndexer/addIndexerScenarioHelpers.js';
import { buildSetGenesisEpochPayload } from './setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { setupRemoveIndexerScenario } from './removeIndexer/removeIndexerScenarioHelpers.js';

async function setupIndexerPeers(t) {
    const context = await setupStateNetwork({
        nodes: 2,
        useStateBase: true,
        seedIndexers: false,
        stateOptions: { enableErrorApplyLogs: false, enableTxApplyLogs: false }
    });
    t.teardown(() => context.teardown());
    const { state, base } = context.adminBootstrap;
    const peer = selectIndexerCandidatePeer(context);

    await base.append(null);
    await base.update();
    await state.append(await buildAddAdminRequesterPayload(context));
    await initializeBalances(context, [[peer.wallet.address, $TNK(10n)]]);
    await whitelistAddress(context, peer.wallet.address);
    await state.append(await buildAddWriterPayload(context));
    await context.sync();
    // Give the writer a non-empty log so it can join the active indexer set.
    await peer.base.append(null);
    await context.sync();
    return context;
}

test('ADD_INDEXER and REMOVE_INDEXER prepare ordered changes and publish the role after confirmation', async t => {
    const context = await setupIndexerPeers(t);
    const { state, base, wallet } = context.adminBootstrap;
    const peer = selectIndexerCandidatePeer(context);
    const key = peer.base.local.key;
    const publicKey = tracCryptoApi.address.decodeSafe(peer.wallet.address);
    const events = [];
    for (const type of [CustomEventType.IS_INDEXER, CustomEventType.IS_NON_INDEXER]) {
        state.on(type, key => events.push({ type, key, signedLength: state.getSignedLength() }));
    }

    for (const promote of [true, false]) {
        const payload = promote ? await buildAddIndexerPayload(context) : await buildRemoveIndexerPayload(context);
        const op = safeDecodeApplyOperation(payload);
        const tx = op.aco.tx.toString('hex');
        const node = { value: payload, from: { key: base.local.key } };
        const eventType = promote ? CustomEventType.IS_INDEXER : CustomEventType.IS_NON_INDEXER;
        const before = base.view.core.length;
        const eventCount = events.length;
        const handler = state._getApplyOperationHandler(op.type);
        const readOnly = { get: key => base.view.get(key) };
        const result = await handler(op, readOnly, { system: base.system }, node, readOnly);
        t.is(result.status, Status.SUCCESS);
        t.alike(result.changes.slice(0, 2), [
            { type: ChangeType.REMOVE_WRITER, key },
            { type: ChangeType.ADD_WRITER, key, isIndexer: promote }
        ]);
        const writes = result.changes.slice(2, -1);
        const keys = [peer.wallet.address, wallet.address, tx];
        t.ok(writes.every(change => change.type === ChangeType.PUT));
        t.alike(writes.map(change => change.key), keys);
        t.alike(writes.at(-1), putChange(tx, payload));
        t.alike(result.changes.at(-1), {
            type: ChangeType.QUEUE_EVENT, event: { txHash: tx, type: eventType, args: [publicKey] }
        });
        t.is(events.length, eventCount, 'preparing a plan does not publish an event');

        await state.append(payload);
        await context.sync();
        await peer.base.append(null);
        await context.sync();
        await base.append(null);
        await context.sync();

        const length = before + keys.length;
        t.is(base.view.core.length, length);
        t.is((await base.system.get(key)).isIndexer, promote);
        t.is(await state.getActiveWriterCount(true), promote ? 0 : 1, 'active count follows the non-admin writer role');
        t.is(await state.getWriterLength(), null, 'the legacy writer counter stays absent');
        t.is(await state.getWriterIndex(0), null, 'the legacy writer index stays absent');
        const entry = nodeEntryUtils.decode((await base.view.get(peer.wallet.address)).value);
        t.is(entry.isIndexer, promote);
        t.alike(entry.wk, key, 'role changes preserve the writing key');
        t.alike(await state.getRegisteredWriterKey(key.toString('hex')), b4a.from(peer.wallet.address), 'the key still maps to its owner');
        t.alike(await peer.base.view.core.treeHash(), await base.view.core.treeHash());
        t.alike(await peer.base.system.core.treeHash(), await base.system.core.treeHash());
        t.is(events.length, eventCount + 1, 'one event for the signed role change');
        t.is(events.at(-1).type, eventType);
        t.alike(events.at(-1).key, publicKey);
        t.ok(events.at(-1).signedLength >= length, 'event includes the corresponding signed state');
    }
});

test('Before genesis an indexer change updates TXV for subsequent operations in the same batch', async t => {
    const context = await setupIndexerPeers(t);
    const { state, base } = context.adminBootstrap;
    const peer = selectIndexerCandidatePeer(context);
    const key = peer.base.local.key;
    const before = base.view.core.length;
    const add = await buildAddIndexerPayload(context);
    const stale = await buildRemoveIndexerPayload(context);
    const nextKeys = [...base.system.indexers.map(indexer => indexer.key), key];
    const txv = await tracCryptoApi.hash.blake3(b4a.concat(nextKeys));
    const remove = await buildRemoveIndexerPayloadWithTxValidity(context, txv);

    await state.append([add, stale, remove]);
    await context.sync();

    t.is(base.view.core.length - before, 6, 'only the promotion and valid demotion write to the view');
    for (const payload of [add, remove]) {
        const tx = safeDecodeApplyOperation(payload).aco.tx.toString('hex');
        t.alike((await base.view.get(tx)).value, payload);
    }
    const staleTx = safeDecodeApplyOperation(stale).aco.tx.toString('hex');
    t.is(await base.view.get(staleTx), null, 'the stale demotion did not leave a receipt');
    t.absent((await base.system.get(key)).isIndexer);
    t.absent(nodeEntryUtils.decode((await base.view.get(peer.wallet.address)).value).isIndexer);
    t.alike(await peer.base.view.core.treeHash(), await base.view.core.treeHash());
    t.alike(await peer.base.system.core.treeHash(), await base.system.core.treeHash());
});

test('REMOVE_INDEXER rejects an admin removing its own role with two active indexers', async t => {
    const context = await setupIndexerPeers(t);
    const { state, base, wallet } = context.adminBootstrap;
    const peer = selectIndexerCandidatePeer(context);
    await state.append(await buildAddIndexerPayload(context));
    await context.sync();
    t.is(base.system.indexers.length, 2, 'the last-indexer guard does not apply');

    // The local builder excludes this target. The contract must enforce the same rule.
    const op = safeDecodeApplyOperation(await buildRemoveIndexerPayload(context));
    op.aco.ia = b4a.from(op.address);
    const message = createMessage(config.networkId, op.aco.txv, op.aco.ia, op.aco.in, op.type);
    op.aco.tx = await tracCryptoApi.hash.blake3(message);
    op.aco.is = wallet.sign(op.aco.tx);
    const value = safeEncodeApplyOperation(op);
    const node = { value, from: { key: base.local.key } };
    const readOnly = { get: key => base.view.get(key) };
    const result = await state._handleApplyRemoveIndexerOperation(op, readOnly, base, node, readOnly);
    t.is(result.status, Status.FAILURE);
    t.is(result.reason, 'Admin cannot remove its own indexer role.');
    t.is(result.changes.length, 0, 'no writes, membership changes or events are prepared');

    const before = await base.view.core.treeHash();
    const admin = (await base.view.get(wallet.address)).value;
    const events = [];
    state.on(CustomEventType.IS_NON_INDEXER, key => events.push(key));
    await state.append(value);
    await context.sync();

    for (const replica of [base, peer.base]) {
        t.is(replica.system.indexers.length, 2);
        t.ok((await replica.system.get(base.local.key)).isIndexer, 'admin remains an Autobase indexer');
        t.alike((await replica.view.get(wallet.address)).value, admin, 'admin role and balance are unchanged');
        t.is(await replica.view.get(op.aco.tx.toString('hex')), null, 'no transaction receipt');
        t.alike(await replica.view.core.treeHash(), before);
    }
    t.alike(events, []);
});

test('REMOVE_INDEXER rejects the last active indexer before any membership changes', async t => {
    const context = await setupRemoveIndexerScenario(t);
    const { state, base } = context.adminBootstrap;
    const key = selectIndexerCandidatePeer(context).base.local.key;
    const host = { system: { indexers: [{ key }] } };
    const txv = await tracCryptoApi.hash.blake3(key);
    const value = await buildRemoveIndexerPayloadWithTxValidity(context, txv);
    const node = { value, from: { key: base.local.key } };
    const readOnly = { get: key => base.view.get(key) };
    const result = await state._handleApplyRemoveIndexerOperation(safeDecodeApplyOperation(value), readOnly, host, node, readOnly);
    t.alike(result, { status: Status.FAILURE, changes: [], reason: 'Cannot remove the last indexer.' });
});

for (const initiallyPromoted of [false, true]) {
    test(`Epoch zero keeps its original TXVs across membership changes starting with ${initiallyPromoted ? 2 : 1} indexers`, async t => {
        const context = await setupIndexerPeers(t);
        const { state, base } = context.adminBootstrap;
        const peer = selectIndexerCandidatePeer(context);
        const change = async promote => {
            await state.append(promote ? await buildAddIndexerPayload(context) : await buildRemoveIndexerPayload(context));
            await context.sync();
            await peer.base.append(null);
            await context.sync();
            await base.append(null);
            await context.sync();
        };
        if (initiallyPromoted) await change(true);
        const legacy = await state.getIndexerSequenceState();
        await state.append(await buildSetGenesisEpochPayload(context));
        await context.sync();
        const expected = { current: await state.get(EntryType.EPOCH + '0'), previous: legacy };
        t.ok(expected.current);
        t.alike(await state.getTxvWindow(), expected);
        for (const promote of [!initiallyPromoted, initiallyPromoted]) {
            await change(promote);
            t.is(base.system.indexers.length, promote ? 2 : 1);
            t.alike(await state.getTxvWindow(), expected);
            t.alike(await peer.state.getTxvWindow(), expected);
            t.is(await state._validateTxvApply(legacy, base.view, base), null);
            t.is(await state._validateTxvApply(expected.current, base.view, base), null);
            t.is(await state.get('/txv/window'), null);
        }
    });
}
