import test from 'brittle';
import sinon from 'sinon';
import { safeDecodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { ChangeType, validChanges } from '../../../../src/core/state/contracts/ApplyChanges.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import nodeEntryUtils from '../../../../src/core/state/utils/nodeEntry.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { CustomEventType, EntryType } from '../../../../src/utils/constants.js';
import { setupStateNetwork } from '../../../helpers/StateNetworkFactory.js';
import { keepBareAliveForVdf } from '../../../helpers/vdf.js';
import { assertPreparedWrites, prepareOperation } from './common/prepareOperation.js';
import { buildAddAdminRequesterPayload } from './addAdmin/addAdminScenarioHelpers.js';
import { setupBalanceInitializationScenario, buildBalanceInitializationPayload } from './balanceInitialization/balanceInitializationScenarioHelpers.js';
import { buildDisableInitializationPayload } from './disableInitialization/disableInitializationScenarioHelpers.js';
import { buildBootstrapDeploymentPayload } from './bootstrapDeployment/bootstrapDeploymentScenarioHelpers.js';
import { setupTransferScenario, buildTransferPayload } from './transfer/transferScenarioHelpers.js';
import { buildTxOperationPayload } from './txOperation/txOperationScenarioHelpers.js';
import { setupSetGenesisEpochScenario, buildSetGenesisEpochPayload } from './setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { buildSetConsensusConfigPayload } from './setConsensusConfig/setConsensusConfigScenarioHelpers.js';
import { buildSetEpochPayload, VDF_DIFFICULTY } from './setEpoch/setEpochScenarioHelpers.js';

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

test('TRANSFER preserves historical write order for separate and overlapping accounts', async t => {
    const context = await setupTransferScenario(t);
    const { senderPeer, recipientPeer, validatorPeer } = context.transferScenario;
    const sender = senderPeer.wallet.address;
    const recipient = recipientPeer.wallet.address;
    const validator = validatorPeer.wallet.address;
    for (const [recipientAddress, keys] of [
        [recipient, [recipient, sender, validator, recipient]],
        [sender, [sender, validator]],
        [validator, [validator, sender, validator]]
    ]) {
        const payload = await buildTransferPayload(context, { recipientAddress });
        const tx = safeDecodeApplyOperation(payload).tro.tx.toString('hex');
        const changes = await assertPreparedWrites(t, validatorPeer, payload, [...keys, tx]);
        if (recipientAddress !== sender) t.alike(changes[0], changes.at(-2), 'repeated writes have identical bytes');
    }

    const tooMuch = await buildTransferPayload(context, { amount: $TNK(1000000n) });
    t.alike(await prepareOperation(validatorPeer, tooMuch), {
        status: Status.IGNORE, changes: [], reason: 'Transfer operation skipped.'
    });
});

test('A TX can use a deployment from the same batch and is charged only once', async t => {
    const context = await setupTransferScenario(t);
    const { senderPeer: deployerPeer, recipientPeer: broadcasterPeer, validatorPeer } = context.transferScenario;
    const { base } = validatorPeer;
    const externalBootstrap = deployerPeer.base.local.key;
    const deployment = await buildBootstrapDeploymentPayload(context, { validatorPeer, deployerPeer, externalBootstrap });
    const tx = await buildTxOperationPayload(context, { validatorPeer, broadcasterPeer, externalBootstrap });
    const deploymentKey = EntryType.DEPLOYMENT + externalBootstrap.toString('hex');
    const txKey = safeDecodeApplyOperation(tx).txo.tx.toString('hex');
    const changes = await assertPreparedWrites(t, validatorPeer, deployment, [
        deploymentKey, deployerPeer.wallet.address, validatorPeer.wallet.address, safeDecodeApplyOperation(deployment).bdo.tx.toString('hex')
    ]);
    t.alike(await prepareOperation(validatorPeer, tx), {
        status: Status.FAILURE, changes: [], reason: 'Bootstrap has not been registered.'
    });
    const staged = new Map(changes.map(({ key, value }) => [key, value]));
    const txChanges = await assertPreparedWrites(t, validatorPeer, tx, [
        broadcasterPeer.wallet.address, validatorPeer.wallet.address, deployerPeer.wallet.address, txKey
    ], staged);

    const start = base.view.core.length;
    await base.append([deployment, tx, tx]);
    await base.update();
    t.is(base.view.core.length - start, 8, 'four writes per accepted operation');
    for (const { key, value } of txChanges) t.alike((await base.view.get(key)).value, value);
    t.alike(await prepareOperation(validatorPeer, tx), {
        status: Status.IGNORE, changes: [], reason: 'Operation has already been applied.'
    });
    await context.sync();
    t.alike(await broadcasterPeer.base.view.core.treeHash(), await base.view.core.treeHash());
});

test('Genesis and consensus config changes stay unpublished if the batch fails to flush', async t => {
    const context = await setupSetGenesisEpochScenario(t);
    const peer = context.adminBootstrap;
    const { state, base, wallet } = peer;
    const genesis = await buildSetGenesisEpochPayload(context);
    const config = await buildSetConsensusConfigPayload(context);
    const events = [];
    for (const type of [CustomEventType.GENESIS_EPOCH_CREATED, CustomEventType.CONSENSUS_CONFIG_CHANGED]) {
        state.on(type, () => events.push(type));
    }

    const first = await prepareOperation(peer, genesis);
    t.is(first.status, Status.SUCCESS);
    t.ok(validChanges(first.changes));
    t.alike(first.changes.at(-1), {
        type: ChangeType.QUEUE_EVENT,
        event: { type: CustomEventType.GENESIS_EPOCH_CREATED, args: [{ epoch: 0n, proposerAddress: wallet.address }] }
    });
    const staged = base.view.batch();
    let second;
    try {
        for (const { key, value } of first.changes.slice(0, -1)) await staged.put(key, value);
        const node = { value: config, from: { key: base.local.key } };
        second = await state._handleApplySetConsensusConfig(safeDecodeApplyOperation(config), base.view, base, node, staged);
    } finally {
        await staged.close();
    }
    t.is(second.status, Status.SUCCESS);
    t.ok(validChanges(second.changes));
    t.alike(second.changes.at(-1), {
        type: ChangeType.QUEUE_EVENT,
        event: { txHash: safeDecodeApplyOperation(config).cco.tx.toString('hex'), type: CustomEventType.CONSENSUS_CONFIG_CHANGED, args: [] }
    });
    t.alike(events, [], 'preparation is silent');

    const batch = base.view.batch();
    const writes = sinon.spy(batch, 'put');
    sinon.stub(batch, 'flush').rejects(new Error('test flush failure'));
    sinon.spy(batch, 'close');
    const nodes = [genesis, config].map(value => ({ value, from: { key: base.local.key } }));
    const view = { batch: () => batch, core: base.view.core };
    await t.exception(() => state.applyHandler(nodes, view, { system: base.system }), /test flush failure/);
    t.ok(batch.close.calledOnce);
    t.ok(writes.calledWith(EntryType.CONSENSUS_CONFIG_RECORD + 1), 'the second operation saw genesis');
    await state.handleViewUpdate(Number.MAX_SAFE_INTEGER, base.view);
    t.alike(events, [], 'failed flush leaves no pending events');
});

test('Autobase publishes genesis, epoch and config events in signed view order', async t => {
    keepBareAliveForVdf(t);
    const context = await setupStateNetwork({
        nodes: 1, useStateBase: true, seedIndexers: false, stateOptions: { enableTxApplyLogs: false }
    });
    t.teardown(() => context.teardown());
    const peer = context.adminBootstrap;
    const { state, base } = peer;
    await state.append(null);
    await state.append(await buildAddAdminRequesterPayload(context));

    const events = [];
    for (const type of [CustomEventType.GENESIS_EPOCH_CREATED, CustomEventType.EPOCH_CREATED, CustomEventType.CONSENSUS_CONFIG_CHANGED]) {
        state.on(type, () => events.push([type, state.getSignedLength()]));
    }
    const genesisPublished = new Promise(resolve => state.once(CustomEventType.GENESIS_EPOCH_CREATED, resolve));
    await state.append(await buildSetGenesisEpochPayload(context, { difficulty: VDF_DIFFICULTY }));
    await state.refresh();
    await genesisPublished;
    const genesisLength = base.view.core.length;
    t.alike(events, [[CustomEventType.GENESIS_EPOCH_CREATED, genesisLength]]);

    const epoch = await buildSetEpochPayload(context, { approverNodes: [] });
    const result = await prepareOperation(peer, epoch);
    t.is(result.status, Status.SUCCESS);
    t.ok(validChanges(result.changes));
    t.alike(result.changes.slice(0, -1).map(change => change.key), [
        EntryType.EPOCH_CURRENT, EntryType.EPOCH + 1, EntryType.EPOCH_HASH + result.changes[1].value.toString('hex')
    ]);
    t.is(result.changes.at(-1).event.type, CustomEventType.EPOCH_CREATED);
    t.is(events.length, 1, 'preparation did not publish the epoch');

    const configPublished = new Promise(resolve => state.once(CustomEventType.CONSENSUS_CONFIG_CHANGED, resolve));
    await state.append([epoch, await buildSetConsensusConfigPayload(context)]);
    await state.refresh();
    await configPublished;
    const length = base.view.core.length;
    t.is(length, genesisLength + 6);
    t.alike(events, [
        [CustomEventType.GENESIS_EPOCH_CREATED, genesisLength],
        [CustomEventType.EPOCH_CREATED, length],
        [CustomEventType.CONSENSUS_CONFIG_CHANGED, length]
    ]);
});
