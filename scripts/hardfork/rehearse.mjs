// Exercise the original bridge and a second fork after genesis on a disposable store.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Corestore from 'corestore';
import Autobase from 'autobase';
import { loadLegacyRelease, loadRelease } from '../../tests/helpers/hardfork.js';
import { safeDecodeApplyOperation } from '../../src/codecs/apply/applyOperationCodec.js';
import { $TNK } from '../../src/core/state/utils/balance.js';
import { createForkPlan } from './legacy.js';
import HF001 from '../../src/core/hardfork/forks/HF001.js';
import { ForkExecutor } from '../../src/core/hardfork/ForkExecutor.js';
import { createForkCheckpoint } from '../../src/core/hardfork/CheckpointVerifier.js';
import { overrideConfig } from '../../tests/helpers/config.js';
import { createWallet } from '../../tests/helpers/autobaseTestHelpers.js';
import { buildAddAdminRequesterPayload } from '../../tests/unit/state/apply/addAdmin/addAdminScenarioHelpers.js';
import { buildAddWriterPayload, buildRemoveWriterPayload } from '../../tests/unit/state/apply/addWriter/addWriterScenarioHelpers.js';
import { initializeBalances, whitelistAddress } from '../../tests/unit/state/apply/common/commonScenarioHelper.js';
import { buildSetGenesisEpochPayload } from '../../tests/unit/state/apply/setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { buildSetEpochPayload, VDF_DIFFICULTY } from '../../tests/unit/state/apply/setEpoch/setEpochScenarioHelpers.js';

const directory = await mkdtemp(join(tmpdir(), 'msb-fork-'));

async function assertLegacyWriterIndex(state, adminAddress) {
    assert.equal(await state.getWriterLength(), 1);
    assert.deepEqual(await state.getWriterIndex(0), Buffer.from(adminAddress));
    assert.equal(await state.getWriterIndex(1), null);
}

async function checkWriterRegistration(context, store) {
    const { state, base } = context.adminBootstrap;
    const wallet = await createWallet();
    const writerStore = store.namespace('rehearsal-writer');
    let writerKeyBuffer;
    try {
        writerKeyBuffer = await Autobase.getLocalKey(writerStore);
    } finally {
        await writerStore.close();
    }

    const writingKey = writerKeyBuffer.toString('hex');
    const request = { readerPeer: { wallet }, writerKeyBuffer };
    await initializeBalances(context, [[wallet.address, $TNK(10n)]]);
    await whitelistAddress(context, wallet.address);

    // Only the first registration writes the key-to-address mapping.
    for (const [build, writes, active] of [
        [buildAddWriterPayload, 4, 1],
        [buildRemoveWriterPayload, 3, 0],
        [buildAddWriterPayload, 3, 1]
    ]) {
        const before = base.view.core.length;
        await state.append(await build(context, request));
        await base.update();
        assert.equal(base.view.core.length - before, writes);
        assert.equal(await state.getActiveWriterCount(true), active);
        assert.deepEqual(await state.getRegisteredWriterKey(writingKey), Buffer.from(wallet.address));
        assert.deepEqual((await state.getNodeEntry(wallet.address)).wk, writerKeyBuffer);
    }
}
async function withState(StateClass, { store, wallet, config }, run) {
    const state = new StateClass(store.session(), wallet, config);
    try {
        await state.ready();
        return await run({ adminBootstrap: { state, wallet, config, base: state.base } });
    } finally {
        await state.close();
    }
}

async function prepareLegacyStore(environment, legacy) {
    const { LegacyState, safeEncodeApplyOperation } = legacy;

    return withState(LegacyState, environment, async context => {
        const { state, wallet, config, base } = context.adminBootstrap;
        await state.append(null);
        const addAdmin = safeDecodeApplyOperation(await buildAddAdminRequesterPayload(context));
        await state.append(safeEncodeApplyOperation(addAdmin));
        await base.update();

        const plan = await createForkPlan(base, config);
        const legacyTxv = await state.getIndexerSequenceState();
        await assertLegacyWriterIndex(state, wallet.address);
        return { plan, legacyTxv };
    });
}

// Acknowledgements advance the signed system past the fork without changing the MSB view.
async function appendForkOperation(state, operation) {
    await state.append(operation);
    for (let round = 0; round < 5; round++) {
        await state.append(null);
    }
}

async function runLegacyBridge(environment, legacy, plan) {
    const { BridgeState, signForkPlan, createForkCheckpoint: createLegacyCheckpoint } = await legacy.loadBridge(plan);

    return withState(BridgeState, environment, async ({ adminBootstrap }) => {
        const { state, base, config, wallet } = adminBootstrap;
        const operation = await signForkPlan(base, config, plan, wallet);
        await appendForkOperation(state, operation);
        return createLegacyCheckpoint(base, plan, base.signedLength);
    });
}

async function checkInvalidCheckpoints(environment, firstFork) {
    const { store, wallet, config } = environment;
    const MissingCheckpoint = await loadRelease(config, [{ ...firstFork, checkpoint: null }]);
    assert.throws(() => new MissingCheckpoint(store, wallet, config), /Missing signed hardfork/);

    const { checkpoint } = firstFork;
    const invalid = { ...checkpoint, system: { ...checkpoint.system, hash: '00'.repeat(32) } };
    const WrongCheckpoint = await loadRelease(config, [{ ...firstFork, checkpoint: invalid }]);
    await assert.rejects(withState(WrongCheckpoint, environment, () => {}), /checkpoint mismatch/);
}

async function initializeGenesis(environment, firstFork, legacyTxv) {
    const State = await loadRelease(environment.config, [firstFork]);
    return withState(State, environment, async context => {
        const { state, base, wallet } = context.adminBootstrap;
        assert.deepEqual(await state.getCurrentTxv(), legacyTxv);
        assert.equal(await state.getCurrentEpoch(), null);
        await checkWriterRegistration(context, environment.store);
        await assertLegacyWriterIndex(state, wallet.address);

        const beforeGenesis = base.view.core.length;
        await state.append(await buildSetGenesisEpochPayload(context, { difficulty: VDF_DIFFICULTY }));
        await base.update();
        assert.equal(await state.getCurrentEpoch(), 0n);
        assert.equal(base.view.core.length, beforeGenesis + 6);

        const txvWindow = { current: await state.getEpoch(0n), previous: legacyTxv };
        assert.deepEqual(await state.getTxvWindow(), txvWindow);
        return { txvWindow, viewLength: base.view.core.length };
    });
}

async function prepareSecondFork(environment, firstFork, genesis, executor) {
    const State = await loadRelease(environment.config, [firstFork]);
    return withState(State, environment, async context => {
        const { state, base, wallet, config } = context.adminBootstrap;
        assert.deepEqual(await state.getTxvWindow(), genesis.txvWindow);
        assert.equal(await state.getActiveWriterCount(), 2);
        await assertLegacyWriterIndex(state, wallet.address);

        await state.append(await buildSetEpochPayload(context, { approverNodes: [] }));
        await base.update();
        assert.equal(await state.getCurrentEpoch(), 1n);
        assert.equal(base.view.core.length, genesis.viewLength + 3);

        const txvWindow = await state.getTxvWindow();
        assert.deepEqual(txvWindow, { current: await state.getEpoch(1n), previous: genesis.txvWindow.current });
        assert.equal(await state.get('/txv/window'), null);
        await assert.rejects(createForkPlan(base, config), /Genesis already initialized/);

        const plan = await executor.createPlan(base, config);
        return { plan, txvWindow, viewLength: base.view.core.length };
    });
}

async function runSecondFork(environment, firstFork, executor, plan) {
    const transition = { fork: executor.fork, plan };
    const State = await loadRelease(environment.config, [firstFork], transition);

    return withState(State, environment, async ({ adminBootstrap }) => {
        const { state, base, config, wallet } = adminBootstrap;
        const operation = await executor.signPlan(base, config, plan, wallet);
        await appendForkOperation(state, operation);

        const checkpoint = await createForkCheckpoint(base, plan, base.signedLength);
        assert.notEqual(checkpoint.system.key, firstFork.checkpoint.system.key);
        assert.equal(checkpoint.view.hash, plan.view.hash);
        return { ...executor.fork, checkpoint };
    });
}

async function checkSecondEpoch(environment, forks, { txvWindow, viewLength }) {
    const State = await loadRelease(environment.config, forks);
    await withState(State, environment, async context => {
        const { state, base } = context.adminBootstrap;
        assert.deepEqual(await state.getTxvWindow(), txvWindow);
        assert.equal(base.view.core.length, viewLength);

        await state.append(await buildSetEpochPayload(context, { epoch: 2n, approverNodes: [] }));
        await base.update();
        assert.equal(await state.getCurrentEpoch(), 2n);
        assert.deepEqual((await state.getTxvWindow()).previous, txvWindow.current);
    });

    await withState(State, environment, async ({ adminBootstrap }) => {
        const { state, wallet } = adminBootstrap;
        assert.equal(await state.getCurrentEpoch(), 2n);
        await assertLegacyWriterIndex(state, wallet.address);
        assert.equal(await state.getActiveWriterCount(), 2);
    });
}

async function rehearse(store) {
    const wallet = await createWallet();
    const config = overrideConfig({ bootstrap: await Autobase.getLocalKey(store), confirmationStallTimeout: 0 });
    const environment = { store, wallet, config };

    const legacy = await loadLegacyRelease(directory);
    const { plan, legacyTxv } = await prepareLegacyStore(environment, legacy);
    const checkpoint = await runLegacyBridge(environment, legacy, plan);
    const firstFork = { ...HF001, checkpoint };
    await checkInvalidCheckpoints(environment, firstFork);
    const genesis = await initializeGenesis(environment, firstFork, legacyTxv);

    const executor = new ForkExecutor({ id: 2, previousFork: 1, name: 'rehearsal' });
    const prepared = await prepareSecondFork(environment, firstFork, genesis, executor);
    const secondFork = await runSecondFork(environment, firstFork, executor, prepared.plan);
    await checkSecondEpoch(environment, [firstFork, secondFork], prepared);

    console.log(`Verified trac-msb ${legacy.version} at ${legacy.commit}, HF001, preserved writer history, genesis, epoch 1, HF002, preserved TXVs, epoch 2 and restart.`);
}

try {
    const store = new Corestore(join(directory, 'store'));
    try {
        await rehearse(store);
    } finally {
        await store.close();
    }
} finally {
    await rm(directory, { recursive: true, force: true });
}
