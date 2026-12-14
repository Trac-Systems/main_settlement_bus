import test from 'brittle';
import State from '../../../../src/core/state/State.js';
import nodeEntry from '../../../../src/core/state/utils/nodeEntry.js';
import { BALANCE_FEE, BALANCE_TO_STAKE, BALANCE_ZERO, toBalance } from '../../../../src/core/state/utils/balance.js';
import PartialOperationValidator from '../../../../src/core/network/protocols/validators/shared/validators/PartialOperationValidator.js';
import { safeDecodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { NetworkResultCode } from '../../../../src/utils/constants.js';
import { createWallet } from '../../../helpers/autobaseTestHelpers.js';
import { config } from '../../../helpers/config.js';
import { setupStateNetwork } from '../../../helpers/StateNetworkFactory.js';
import { expectSharedValidatorError } from '../../network/utils/sharedValidatorTestUtils.js';
import { buildAddAdminRequesterPayload } from './addAdmin/addAdminScenarioHelpers.js';
import { initializeBalances } from './common/commonScenarioHelper.js';
import { buildSetGenesisEpochPayload } from './setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { buildSetEpochPayload } from './setEpoch/setEpochScenarioHelpers.js';
import { buildTransferPayload, DEFAULT_INITIAL_BALANCE, setupTransferScenario } from './transfer/transferScenarioHelpers.js';

// Model an existing chain that already has genesis when the fork activates at epoch 1.
class ScheduledForkState extends State {
    constructor(store, wallet, networkConfig) {
        Object.defineProperty(networkConfig, 'txvActivationEpoch', { value: 1n });
        super(store, wallet, networkConfig);
    }
}

test('State.apply switches TXV at the exact SET_EPOCH position and expires a signed transfer after two epochs', async t => {
    if (globalThis.Bare) {
        // Keep the Bare test runner alive while the VDF subprocess closes its pipes.
        const timer = setInterval(() => {}, 100);
        t.teardown(() => clearInterval(timer));
    }
    const network = await setupStateNetwork({
        nodes: 2, useStateBase: true, seedIndexers: false, stateClass: ScheduledForkState,
        stateOptions: { enableTxApplyLogs: false, enableErrorApplyLogs: false },
    });
    t.teardown(() => network.teardown());
    const { state, wallet } = network.adminBootstrap;
    const senderPeer = network.peers[1];
    const recipientPeer = { wallet: await createWallet() };
    const transfer = txValidity => buildTransferPayload(network, {
        senderPeer, recipientPeer, validatorPeer: network.adminBootstrap, txValidity,
    });
    const difficulty = 1;
    const discriminantBitSize = 1024;
    const epoch = id => buildSetEpochPayload(network, {
        epoch: id, approverNodes: [], vdfDifficulty: difficulty, vdfDiscriminantSize: discriminantBitSize,
    });
    const recorded = (payload, reader = state) => reader.getSigned(safeDecodeApplyOperation(payload).tro.tx.toString('hex'));
    const validator = new PartialOperationValidator(state, wallet.address, config);

    await state.append(null);
    await state.append(await buildAddAdminRequesterPayload(network));
    await initializeBalances(network, [[senderPeer.wallet.address, DEFAULT_INITIAL_BALANCE]]);
    await state.append(await buildSetGenesisEpochPayload(network, { difficulty, discriminantBitSize }));
    await state.refresh();

    const legacy = await state.getIndexerSequenceState();
    const genesis = await state.requireEpoch(0n);
    t.alike(await state.getCurrentTxv(), legacy);
    const before = await transfer(legacy);
    const after = await transfer(legacy);
    const preForkHash = await transfer(genesis);
    await state.append([before, await epoch(1n), after, preForkHash]);
    await state.refresh();
    t.alike(await recorded(before), before, 'legacy TXV is valid before the fork in the same batch');
    t.is(await recorded(after), null, 'legacy TXV expires at activation');
    t.is(await recorded(preForkHash), null, 'genesis predates the fork');

    const first = await state.requireEpoch(1n);
    t.alike(await state.getCurrentTxv(), first);
    const delayed = await transfer(first);
    const expired = await transfer(first);
    await validator.validateTransactionValidity(safeDecodeApplyOperation(delayed));
    await state.append(await epoch(2n));
    await state.refresh();
    t.alike(await state.getCurrentTxv(), await state.requireEpoch(2n));
    await expectSharedValidatorError(t, () => validator.validateTransactionValidity(safeDecodeApplyOperation(delayed)),
        NetworkResultCode.RESULT_CODE_TX_EXPIRED, 'expired');
    await state.append([delayed, await epoch(3n), expired]);
    await state.refresh();
    t.is(await state.requireCurrentEpoch(), 3n);
    t.alike(await recorded(delayed), delayed, 'apply still accepts the previous epoch');
    t.is(await recorded(expired), null, 'apply rejects the same reference two epochs later');
    const current = await transfer(await state.getCurrentTxv());
    await state.append(current);
    await state.refresh();
    t.alike(await recorded(current), current);

    // The second node first sees the log after activation and must replay pre-fork TXV in order.
    const reader = senderPeer.state;
    t.is(await reader.getCurrentEpoch(), null);
    await network.sync();
    t.alike(await reader.getCurrentTxv(), await state.getCurrentTxv());
    for (const payload of [before, after, preForkHash, delayed, expired, current]) {
        t.alike(await recorded(payload, reader), await recorded(payload));
    }
    t.alike(await reader.getNodeEntry(senderPeer.wallet.address), await state.getNodeEntry(senderPeer.wallet.address));
});

test('State.apply charges a regular writer for a legacy transfer appended after activation', async t => {
    const network = await setupTransferScenario(t);
    const { validatorPeer, senderPeer } = network.transferScenario;
    const transfer = await buildTransferPayload(network);
    const admin = network.adminBootstrap.base;
    await admin.append(await buildSetGenesisEpochPayload(network));
    await admin.update();
    await network.sync();
    const { base } = validatorPeer;
    const writer = async () => nodeEntry.decode((await base.view.get(validatorPeer.wallet.address)).value);
    const before = await writer();
    const sender = await base.view.get(senderPeer.wallet.address);
    t.ok(before.isWriter && !before.isIndexer);
    t.alike(before.stakedBalance, BALANCE_TO_STAKE.value);

    await base.append(transfer);
    await base.update();
    const after = await writer();
    t.is(await base.view.get(safeDecodeApplyOperation(transfer).tro.tx.toString('hex')), null);
    t.alike((await base.view.get(senderPeer.wallet.address)).value, sender.value);
    t.ok(after.isWhitelisted && !after.isWriter && !after.isIndexer);
    t.alike(after.stakedBalance, BALANCE_ZERO.value);
    t.alike(after.balance, toBalance(before.balance).add(BALANCE_TO_STAKE.sub(BALANCE_FEE)).value);
});
