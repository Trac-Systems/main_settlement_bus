import test from 'brittle';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Autobase from 'autobase';
import Corestore from 'corestore';
import { createForkPlan } from '../../scripts/hardfork/legacy.js';
import { findLegacyCommit, root } from '../../scripts/hardfork/legacySource.mjs';
import { ForkExecutor } from '../../src/core/hardfork/ForkExecutor.js';
import { createSyncCheckpoint } from '../../src/core/hardfork/CheckpointVerifier.js';
import { ConfirmationWatch } from '../../src/core/state/ConfirmationWatch.js';
import HF001 from '../../src/core/hardfork/forks/HF001.js';
import { encodeApplyOperation, safeDecodeApplyOperation } from '../../src/codecs/apply/applyOperationCodec.js';
import { applyStateMessageFactory } from '../../src/messages/state/applyStateMessageFactory.js';
import PartialTransferValidator from '../../src/core/network/protocols/validators/shared/validators/PartialTransferValidator.js';
import { createBroadcastTransactionOperationStrategies } from '../../src/core/network/protocols/validators/v1/handlers/broadcastTransaction/BroadcastTransactionOperationStrategies.js';
import { sanitizeDecodedPartialTransaction } from '../../src/core/network/protocols/validators/v1/handlers/broadcastTransaction/BroadcastTransactionPayloadUtils.js';
import TransactionPoolService, { TransactionPoolExpiredError } from '../../src/core/network/services/TransactionPoolService.js';
import TransactionCommitService from '../../src/core/network/services/TransactionCommitService.js';
import { NetworkResultCode, OperationType } from '../../src/utils/constants.js';
import { bufferToBigInt } from '../../src/utils/amountSerialization.js';
import { $TNK } from '../../src/core/state/utils/balance.js';
import { FEE } from '../../src/core/state/utils/transaction.js';
import { createWallet, replicate, sync } from '../helpers/autobaseTestHelpers.js';
import { overrideConfig } from '../helpers/config.js';
import { callEpochRpc, createEpochReadApi } from '../helpers/epochRpc.js';
import { loadLegacyRelease, loadRelease } from '../helpers/hardfork.js';
import { expectSharedValidatorError } from '../unit/network/utils/sharedValidatorTestUtils.js';
import { buildSetGenesisEpochPayload } from '../unit/state/apply/setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { buildSetEpochPayload } from '../unit/state/apply/setEpoch/setEpochScenarioHelpers.js';

const genesisOptions = { difficulty: 1, discriminantBitSize: 1024 };

test('HF001 | builder requires an explicit local source and an HF001 plan', async t => {
    const directory = await t.tmp();
    const plan = join(directory, 'plan.json');
    const output = join(directory, 'bridge');
    await writeFile(plan, JSON.stringify({ forkId: 2, previousFork: 1 }));
    const commit = findLegacyCommit('HEAD');
    const build = (...args) => execFileSync(process.execPath, [
        'scripts/hardfork/build-bridge.mjs', '--plan', plan, '--output', output, ...args
    ], { cwd: root, stdio: 'pipe', env: { ...process.env, MSB_LEGACY_REF: commit } });

    t.exception(() => build(), /Usage: .*--from/);
    t.exception(() => build('--from', 'HEAD~1'), /release tag or a full commit SHA/);
    t.exception(() => build('--from', 'missing-hf001-fixture'), /unavailable locally/);
    t.exception(() => build('--from', commit), /Expected a pre-genesis HF001 plan/);
    t.absent(existsSync(output), 'invalid input leaves no partial release');
});

async function setupNetwork(t, count = 4) {
    const peers = [];
    for (let i = 0; i < count; i++) {
        peers.push({ store: new Corestore(await t.tmp()), wallet: await createWallet() });
    }
    const [adminBootstrap, first, second, validator] = peers;
    const indexers = [adminBootstrap, first, second];
    const config = overrideConfig({
        bootstrap: await Autobase.getLocalKey(adminBootstrap.store),
        confirmationStallTimeout: 0,
        enableTxApplyLogs: false
    });
    let online = [];
    let disconnect;
    let bases;

    async function close() {
        await disconnect?.();
        disconnect = null;
        await Promise.all(online.map(peer => peer.state?.close()));
        online = [];
    }

    t.teardown(async () => {
        await close();
        await Promise.all(peers.map(peer => peer.store.close()));
    }, { force: true });

    async function open(State, participants = peers, returning = []) {
        await close();
        online = participants;
        for (const peer of online) {
            peer.state = new State(peer.store.session(), peer.wallet, config);
            peer.base = peer.state.base;
            // Drive acknowledgements explicitly so the fork plan stays fixed across restarts.
            peer.base._ackInterval = 0;
            peer.base._ackThreshold = 0;
            if (returning.includes(peer)) {
                const manager = peer.state._hardforkManager;
                const initialize = manager.initialize.bind(manager);
                manager.initialize = base => initialize(base, () => replicate([adminBootstrap.store, peer.store]));
            }
        }
        await Promise.all(online.map(peer => peer.state.ready()));
        bases = online.map(peer => peer.base);
        if (bases.length > 1) disconnect = replicate(bases);
        await sync(bases);
    }

    async function append(peer, payload) {
        await peer.base.append(payload);
        await sync(bases);
    }

    async function confirm() {
        await sync(bases);
        for (let round = 0; round < 4; round++) {
            for (const peer of online) {
                if (peer.base.isIndexer && peer.base.writable) await append(peer, null);
            }
        }
    }

    return { peers, adminBootstrap, indexers, validator, config, open, append, confirm };
}

async function initializeLegacyNetwork(network, legacy, sender, recipient, offline = []) {
    const { peers, adminBootstrap: admin, indexers, validator, config, append, confirm } = network;
    const factory = wallet => legacy.applyStateMessageFactory(wallet, config);
    const submit = operation => append(admin, legacy.safeEncodeApplyOperation(operation));
    const address = admin.wallet.address;
    await append(admin, null);
    const txv = await admin.state.getIndexerSequenceState();
    await submit(await factory(admin.wallet).buildCompleteAddAdminMessage(address, admin.base.local.key, txv));

    const writers = peers.slice(1).map(peer => ({ wallet: peer.wallet, key: peer.base.local.key })).concat(offline);
    for (const wallet of [...writers.map(peer => peer.wallet), sender, recipient]) {
        await submit(await factory(admin.wallet).buildCompleteBalanceInitializationMessage(
            address, wallet.address, $TNK(100n), txv
        ));
    }
    for (const { wallet, key } of writers) {
        await submit(await factory(admin.wallet).buildCompleteAppendWhitelistMessage(address, wallet.address, txv));
        const { address: requester, rao } = await factory(wallet).buildPartialAddWriterMessage(
            wallet.address, key, txv, 'buffer'
        );
        const signer = await admin.state.isAdminAllowedToValidate() ? admin : validator;
        const operation = await factory(signer.wallet).buildCompleteAddWriterMessage(
            requester, rao.tx, rao.txv, rao.iw, rao.in, rao.is
        );
        await append(signer, legacy.safeEncodeApplyOperation(operation));
    }
    for (const peer of indexers.slice(1)) {
        await submit(await factory(admin.wallet).buildCompleteAddIndexerMessage(
            address, peer.wallet.address, await admin.state.getIndexerSequenceState()
        ));
        await confirm();
    }
}

async function upgrade(t, legacy, network, { adminOnly = false, peers = network.peers } = {}) {
    const { adminBootstrap: admin, config, open, append, confirm } = network;
    const participants = adminOnly ? [admin] : peers;
    if (adminOnly) await open(legacy.LegacyState, participants);
    const plan = await createForkPlan(admin.base, config);
    const signers = adminOnly ? [admin] : network.indexers;
    t.alike(plan.indexers, signers.map(peer => peer.base.local.key.toString('hex')), 'planned indexer order');
    for (const peer of participants.slice(1)) {
        t.alike(await createForkPlan(peer.base, config), plan, 'peers agree on the fork plan');
    }

    const { BridgeState, signForkPlan, createForkCheckpoint } = await legacy.loadBridge(plan);
    await open(BridgeState, participants);
    const operation = await signForkPlan(admin.base, config, plan, admin.wallet);
    const executor = new ForkExecutor(HF001);
    t.alike(operation, await executor.signPlan(admin.base, config, plan, admin.wallet),
        'the bridge and the shared executor sign the same HF001 operation');
    await append(admin, operation);
    await confirm();
    const length = admin.base.signedLength;
    const checkpoint = await createForkCheckpoint(admin.base, plan, length);
    t.alike(checkpoint.indexers, plan.indexers, 'checkpoint preserves the fork membership');
    t.is(checkpoint.view.hash, plan.view.hash, 'fork preserves the signed MSB view');
    if (adminOnly) {
        t.ok(peers.slice(1).every(peer => peer.state.closed), 'only the admin was online through checkpoint creation');
        // Returning writers catch up on the same bridge before any 0.3.x operations.
        await open(BridgeState, peers);
    }
    for (const peer of peers) {
        t.alike(await createForkCheckpoint(peer.base, plan, length), checkpoint, 'peers agree on HF001');
    }
    const State = await loadRelease(config, [{ ...HF001, checkpoint }]);
    await open(State, peers);
    return { State, checkpoint };
}

function transferRequest(partial, encode) {
    return { bytes: encode(partial), hash: partial.tro.tx.toString('hex'), signature: partial.tro.is };
}

async function completeTransfer(t, peer, config, request) {
    const strategies = createBroadcastTransactionOperationStrategies({
        partialTransferValidator: new PartialTransferValidator(peer.state, peer.wallet.address, config),
        createApplyStateMessageFactory: () => applyStateMessageFactory(peer.wallet, config)
    });
    const partial = safeDecodeApplyOperation(request.bytes);
    sanitizeDecodedPartialTransaction(partial);
    const complete = await strategies.get(OperationType.TRANSFER).build(partial);
    t.is(complete.tro.tx.toString('hex'), request.hash, 'validator preserves the user transaction hash');
    t.alike(complete.tro.is, request.signature, 'validator preserves the user signature');
    return encodeApplyOperation(complete);
}

async function assertWindow(t, network, epoch, current, previous) {
    for (const { state } of network.peers) {
        t.is(await state.getCurrentEpoch(), epoch);
        t.alike(await state.getCurrentTxv(), current);
        t.alike(await state.getTxvWindow(), { current, previous });
    }
}

async function signedHashes(base) {
    return {
        system: await base.system.core.treeHash(base.signedLength),
        view: await base.view.core.treeHash(base.view.core.signedLength)
    };
}

function buildFirstEpoch(network) {
    return buildSetEpochPayload(network, {
        epoch: 1n,
        approverNodes: network.indexers.slice(1),
        vdfDifficulty: genesisOptions.difficulty,
        vdfDiscriminantSize: genesisOptions.discriminantBitSize
    });
}

async function assertMembership(t, network, keys) {
    for (const { base, state, wallet } of network.peers) {
        t.is(base.view.core.signedLength, base.view.core.length, 'membership change is signed');
        t.is(base.system.pendingIndexers.length, 0, 'no pending promotions');
        t.alike(base.system.indexers.map(entry => entry.key), keys, 'ordered indexer keys');
        t.is(base.core.manifest.quorum, Math.floor(keys.length / 2) + 1, 'Autobase quorum');
        const node = await state.getNodeEntry(wallet.address);
        t.ok(node.isWriter && node.wk.equals(base.local.key), 'writer registration preserved');
        t.is(node.isIndexer, keys.some(key => key.equals(node.wk)), 'MSB role matches Autobase');
    }
}

async function prepareOfflineReader(t, network, State) {
    const store = new Corestore(await t.tmp());
    const wallet = await createWallet();
    const attach = () => replicate([network.adminBootstrap.store, store]);
    let state;

    t.teardown(async () => {
        await state?.close();
        await store.close();
    }, { force: true });

    async function open(connect, config = network.config) {
        state = new State(store.session(), wallet, config);
        // Keep the actual startup sequence and replace only peer discovery.
        const manager = state._hardforkManager;
        const initialize = manager.initialize.bind(manager);
        manager.initialize = base => initialize(base, connect);
        await state.ready();
        return state.base;
    }

    const base = await open(attach);
    const systemBlock = base.core.signedLength - 1;
    const viewBlock = base.view.core.signedLength - 1;
    base.pause();

    return async function checkRestart() {
        const { base: admin } = network.adminBootstrap;
        const disconnect = attach();
        try {
            // Let ordinary Autobase fast-forward across both indexer rotations.
            const deadline = Date.now() + 10_000;
            while (!base.fastForwardTo?.key.equals(admin.core.key)) {
                if (Date.now() > deadline) throw new Error('Reader did not get a fast-forward target');
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            base.resume();
            await base.update();
            t.alike(await signedHashes(base), await signedHashes(admin), 'reader caught up across rotations');
            t.absent(await base.core.has(systemBlock), 'fast-forward left the historical system block sparse');
        } finally {
            await disconnect();
            await state.close();
        }

        const isolated = overrideConfig({ bootstrap: network.config.bootstrap, bootstrapTimeout: 100 });
        let timedOut = false;
        const noPeers = () => () => { timedOut = true; };
        await t.exception(() => open(noPeers, isolated), /REQUEST_TIMEOUT/);
        t.ok(timedOut, 'a failed download closes temporary replication');

        let disconnected = false;
        const restarted = await open(() => {
            t.ok(state.base.paused, 'replication starts with apply paused');
            const stop = attach();
            return async () => {
                await stop();
                disconnected = true;
            };
        });
        t.ok(disconnected, 'temporary replication closed before startup completed');
        t.ok(await restarted.core.has(systemBlock), 'restored the signed system block');
        t.ok(await restarted.view.core.has(viewBlock), 'the historical MSB view is available');
        await state.close();

        const offline = await open(() => t.fail('a complete checkpoint should start offline'));
        t.alike(await signedHashes(offline), await signedHashes(admin), 'offline restart preserves signed state');
    };
}

test('HF001 | RPC withholds an invalid indexer TXV until genesis is signed', async t => {
    const legacy = await loadLegacyRelease(await t.tmp());
    const network = await setupNetwork(t);
    const { adminBootstrap: admin, indexers, config, append, confirm } = network;
    await network.open(legacy.LegacyState);
    await initializeLegacyNetwork(network, legacy, await createWallet(), await createWallet());
    await upgrade(t, legacy, network);

    const { state } = admin;
    const msb = await createEpochReadApi(t, state, config);
    const getTxv = () => callEpochRpc(msb, '/v1/txv');
    const original = await state.getIndexerSequenceState();
    const beforeGenesis = { status: 200, body: { txv: original.toString('hex') } };
    t.alike(await getTxv(), beforeGenesis);

    // The fixture only sends indexer ACKs on confirm(). Keep both writes unsigned.
    await append(admin, await buildSetGenesisEpochPayload(network, genesisOptions));
    t.is(await state.getCurrentEpochUnsigned(), 0n);
    t.is(await state.getCurrentEpoch(), null);
    t.alike(await getTxv(), beforeGenesis, 'the original TXV is still valid during pending genesis');

    const remove = await applyStateMessageFactory(admin.wallet, config).buildCompleteRemoveIndexerMessage(
        admin.wallet.address, indexers[2].wallet.address, original
    );
    await append(admin, encodeApplyOperation(remove));
    t.is(await state.getCurrentEpoch(), null);
    t.absent((await state.getIndexerSequenceState()).equals(original), 'the indexer set changed');
    t.alike((await state.getTxvWindow()).previous, original, 'genesis retained the original TXV');
    await t.exception(() => state.getCurrentTxv(), /TXV is temporarily unavailable/);
    t.alike(await getTxv(), {
        status: 503, body: { error: 'TXV is temporarily unavailable. Retry after synchronization.' }
    });

    await confirm();
    const genesis = await state.getEpoch(0n);
    await assertWindow(t, network, 0n, genesis, original);
    t.alike(await getTxv(), { status: 200, body: { txv: genesis.toString('hex') } });
});

test('HF001 | 3 → 1 → 3 indexers restore the original TXV after an isolated admin fork', async t => {
    const legacy = await loadLegacyRelease(await t.tmp());
    t.comment(`Legacy source is trac-msb ${legacy.version} at ${legacy.commit}`);
    const network = await setupNetwork(t);
    const { adminBootstrap: admin, indexers, validator, config, open, append, confirm } = network;
    const sender = await createWallet();
    const recipient = await createWallet();
    await open(legacy.LegacyState);
    await initializeLegacyNetwork(network, legacy, sender, recipient);

    const keys = indexers.map(peer => peer.base.local.key);
    const originalTxv = await admin.state.getIndexerSequenceState();
    await assertMembership(t, network, keys);
    const signTransfer = (factory, txv) => factory(sender, config).buildPartialTransferOperationMessage(
        sender.address, recipient.address, $TNK(1n), txv, 'buffer'
    );
    const held = transferRequest(await signTransfer(legacy.applyStateMessageFactory, originalTxv), legacy.safeEncodeApplyOperation);
    const validate = request => completeTransfer(t, validator, config, request);

    // Both remaining indexers must be online to confirm the second removal.
    const legacyMessages = legacy.applyStateMessageFactory(admin.wallet, config);
    for (let i = indexers.length - 1; i > 0; i--) {
        const remove = await legacyMessages.buildCompleteRemoveIndexerMessage(
            admin.wallet.address, indexers[i].wallet.address, await admin.state.getIndexerSequenceState()
        );
        await append(admin, legacy.safeEncodeApplyOperation(remove));
        await confirm();
        await assertMembership(t, network, keys.slice(0, i));
    }

    const adminTxv = await admin.state.getIndexerSequenceState();
    t.absent(adminTxv.equals(originalTxv), 'changing membership changes pre-genesis TXV');
    const { State } = await upgrade(t, legacy, network, { adminOnly: true });
    await assertMembership(t, network, keys.slice(0, 1));
    await assertWindow(t, network, null, adminTxv, null);
    const checkRestart = await prepareOfflineReader(t, network, State);

    const messages = applyStateMessageFactory(admin.wallet, config);
    for (let i = 1; i < indexers.length; i++) {
        const add = await messages.buildCompleteAddIndexerMessage(
            admin.wallet.address, indexers[i].wallet.address, await admin.state.getCurrentTxv()
        );
        await append(admin, encodeApplyOperation(add));
        await confirm();
        await assertMembership(t, network, keys.slice(0, i + 1));
    }

    // Reopen against the original one-indexer checkpoint after the two key rotations.
    await open(State);
    await assertWindow(t, network, null, originalTxv, null);
    await append(admin, await buildSetGenesisEpochPayload(network, genesisOptions));
    await confirm();
    const genesis = await admin.state.getEpoch(0n);
    await assertWindow(t, network, 0n, genesis, originalTxv);
    await validate(held); // Check eligibility without publishing during maintenance.

    await append(admin, await buildFirstEpoch(network));
    await confirm();
    const first = await admin.state.getEpoch(1n);
    await assertWindow(t, network, 1n, first, genesis);
    await expectSharedValidatorError(t, () => validate(held), NetworkResultCode.RESULT_CODE_TX_EXPIRED);
    t.is(await admin.state.getSigned(held.hash), null, 'the held pre-maintenance transfer never settled');

    const fresh = transferRequest(await signTransfer(applyStateMessageFactory, first), encodeApplyOperation);
    const payload = await validate(fresh);
    await append(validator, payload);
    await confirm();
    const hashes = await signedHashes(admin.base);
    for (const { state, base } of network.peers) {
        t.alike(await state.getSigned(fresh.hash), payload, 'fresh transfer confirmed after maintenance');
        t.alike(await signedHashes(base), hashes, 'signed system and view agree after reopening');
    }
    await checkRestart();
});

test('HF001 | an offline validator returns directly after 3 → 1 → 3 with 16 registered validators', async t => {
    const legacy = await loadLegacyRelease(await t.tmp());
    const network = await setupNetwork(t, 5);
    const { adminBootstrap: admin, validator, indexers, peers, config, open, append, confirm } = network;
    const pending = peers.at(-1);
    const returning = [...indexers, validator];
    const sender = await createWallet();
    const recipient = await createWallet();
    // Eligibility depends on registered writers even if only one comes back online.
    const offline = [];
    for (let i = 0; i < 14; i++) {
        const store = new Corestore(await t.tmp());
        try {
            offline.push({ wallet: await createWallet(), key: await Autobase.getLocalKey(store) });
        } finally {
            await store.close();
        }
    }

    await open(legacy.LegacyState);
    await initializeLegacyNetwork(network, legacy, sender, recipient, offline);
    await confirm();
    t.is(await admin.state.getActiveWriterCount(true), 16);
    t.absent(await admin.state.isAdminAllowedToValidate());
    const writingKey = validator.base.local.key;
    const source = await createForkPlan(admin.base, config);
    // Indexers may sign more ACKs between recording a source and shutting down.
    await confirm();
    t.ok(validator.base.core.signedLength > source.system.length);
    t.is(validator.base.view.core.length, source.view.length);
    // An isolated ACK changes the writer feed without changing the MSB view.
    await open(legacy.LegacyState, [pending]);
    const priorLength = pending.base.local.length;
    await pending.base.append(null);
    t.is(pending.base.local.length, priorLength + 1);
    await open(legacy.LegacyState, indexers);
    const legacyMessages = legacy.applyStateMessageFactory(admin.wallet, config);
    for (const peer of indexers.slice(1).reverse()) {
        const operation = await legacyMessages.buildCompleteRemoveIndexerMessage(
            admin.wallet.address, peer.wallet.address, await admin.state.getIndexerSequenceState()
        );
        await append(admin, legacy.safeEncodeApplyOperation(operation));
        await confirm();
    }

    const { checkpoint } = await upgrade(t, legacy, network, { adminOnly: true, peers: indexers });
    const messages = applyStateMessageFactory(admin.wallet, config);
    for (const peer of indexers.slice(1)) {
        const operation = await messages.buildCompleteAddIndexerMessage(
            admin.wallet.address, peer.wallet.address, await admin.state.getCurrentTxv()
        );
        await append(admin, encodeApplyOperation(operation));
        await confirm();
    }
    await append(admin, await buildSetGenesisEpochPayload(network, genesisOptions));
    await confirm();
    const length = admin.base.signedLength;
    const point = await createSyncCheckpoint(admin.base, checkpoint, length);
    for (const { base } of indexers) t.alike(await createSyncCheckpoint(base, checkpoint, length), point);
    t.alike(point.indexers, source.indexers);
    t.not(point.system.key, checkpoint.system.key);

    const release = sources => loadRelease(config, [{ ...HF001, checkpoint }], null, { checkpoint: point, sources });
    const wrongSource = { ...source, view: { ...source.view, hash: '00'.repeat(32) } };
    const rejected = await release([wrongSource]);
    await t.exception(() => open(rejected, returning, [validator]), /Divergent pre-fork history/);
    t.ok(validator.base.paused, 'rejected history leaves apply paused');

    const wrongSystem = { ...source, system: { ...source.system, hash: '00'.repeat(32) } };
    const wrongPlan = await release([wrongSystem]);
    await t.exception(() => open(wrongPlan, returning, [validator]), /Divergent pre-fork history/);
    t.ok(validator.base.paused, 'the plan is still checked when later ACKs are present');

    const State = await release([source]);
    await t.exception(() => open(State, [...indexers, pending], [pending]), /unconfirmed or inactive local writer/);
    t.ok(pending.base.paused, 'unconfirmed writer remains paused');
    await open(State, returning, [validator]);
    t.alike(validator.base.local.key, writingKey);
    t.alike(validator.base.core.key, admin.base.core.key);
    t.alike(validator.base.view.core.key, admin.base.view.core.key);
    t.is(await validator.state.getActiveWriterCount(true), 16);
    t.absent(await admin.state.isAdminAllowedToValidate());
    t.absent(await validator.state.isValidatorAddress(admin.wallet.address));
    t.ok(await validator.state.allowedToValidate(validator.wallet.address));
    t.ok(await admin.state.isValidatorAddress(validator.wallet.address));

    const request = transferRequest(await applyStateMessageFactory(sender, config).buildPartialTransferOperationMessage(
        sender.address, recipient.address, $TNK(1n), await validator.state.getCurrentTxv(), 'buffer'
    ), encodeApplyOperation);
    const transfer = await completeTransfer(t, validator, config, request);
    const commits = new TransactionCommitService(config);
    t.teardown(() => commits.close(), { force: true });
    const pool = new TransactionPoolService(validator.state, validator.wallet.address, commits, config);
    const published = commits.registerPendingCommit(request.hash);
    pool.addTransaction(request.hash, transfer);
    await pool.worker(() => {});
    t.ok((await published).proof?.length, 'returning validator produces a publication proof');

    // The fixture disables Autobase's ACK timer. Drive only the MSB watches,
    // without another user transaction or an epoch proposal.
    let now = 0;
    const watches = indexers.map(peer => new ConfirmationWatch(peer.base, {
        timeout: 120_000,
        writeQueue: peer.state._writeQueue,
        now: () => now
    }));
    const bases = returning.map(peer => peer.base);
    await sync(bases);
    t.absent(await validator.state.getSigned(request.hash), 'publication alone does not confirm the transfer');
    for (let round = 0; round < 40; round++) {
        await Promise.all(watches.map(watch => watch.check()));
        await sync(bases);
        if (await validator.state.getSigned(request.hash)) break;
        now += 2_500;
    }
    t.alike(await validator.state.getSigned(request.hash), transfer);
    t.is(await validator.state.getCurrentEpoch(), 0n);

    await open(State, returning);
    const hashes = await signedHashes(admin.base);
    for (const { state, base } of returning) {
        t.alike(await state.getSigned(request.hash), transfer);
        t.alike(await signedHashes(base), hashes);
    }
});

test('HF001 | transfers signed before the upgrade survive genesis and expire at epoch 1', async t => {
    const legacy = await loadLegacyRelease(await t.tmp());
    t.comment(`Legacy source is trac-msb ${legacy.version} at ${legacy.commit}`);
    const network = await setupNetwork(t);
    const { adminBootstrap: admin, validator, config, peers, append, confirm } = network;
    const sender = await createWallet();
    const recipient = await createWallet();
    await network.open(legacy.LegacyState);
    await initializeLegacyNetwork(network, legacy, sender, recipient);
    const legacyTxv = await admin.state.getIndexerSequenceState();
    const sign = () => legacy.applyStateMessageFactory(sender, config).buildPartialTransferOperationMessage(
        sender.address, recipient.address, $TNK(1n), legacyTxv, 'buffer'
    );
    const { address, tro } = await sign();
    const transfer = await legacy.applyStateMessageFactory(validator.wallet, config).buildCompleteTransferOperationMessage(
        address, tro.tx, tro.txv, tro.in, tro.to, tro.am, tro.is
    );
    const original = legacy.safeEncodeApplyOperation(transfer);
    await append(validator, original);
    await confirm();
    t.alike(await admin.state.getSigned(tro.tx.toString('hex')), original, 'transfer signed before HF001');

    // Keep distinct user-signed bytes offline. Only the validator signs after the upgrade.
    const signLegacy = async () => transferRequest(await sign(), legacy.safeEncodeApplyOperation);
    const beforeGenesis = await signLegacy();
    const atGenesis = await signLegacy();
    const inEpochZero = await signLegacy();
    const queued = await signLegacy();
    const late = await signLegacy();
    const validatorBefore = await admin.state.getNodeEntry(validator.wallet.address);

    await upgrade(t, legacy, network);
    await assertWindow(t, network, null, legacyTxv, null);
    const validate = request => completeTransfer(t, validator, config, request);
    const before = await validate(beforeGenesis);
    await append(validator, before);
    await confirm();
    t.alike(await admin.state.getSigned(beforeGenesis.hash), before, 'legacy TXV works after HF001');

    // Both operations must be signed by the same writer to share an Autobase batch.
    const init = await buildSetGenesisEpochPayload(network, genesisOptions);
    const immediate = await completeTransfer(t, admin, config, atGenesis);
    await append(admin, [init, immediate]);
    await confirm();
    const genesis = await admin.state.getEpoch(0n);
    t.ok(genesis && !genesis.equals(legacyTxv), 'genesis issues a new TXV');
    await assertWindow(t, network, 0n, genesis, legacyTxv);
    await t.exception(() => createForkPlan(admin.base, config), /Genesis already initialized/);
    t.alike(await admin.state.getSigned(atGenesis.hash), immediate, 'legacy TXV survives the genesis batch');

    // Run the same pool worker on either side of the epoch boundary without a timer.
    const commits = new TransactionCommitService(config);
    const pool = new TransactionPoolService(validator.state, validator.wallet.address, commits, config);
    t.teardown(() => commits.close(), { force: true });
    const during = await validate(inEpochZero);
    const published = commits.registerPendingCommit(inEpochZero.hash);
    pool.addTransaction(inEpochZero.hash, during);
    await pool.worker(() => {});
    const receipt = await published;
    t.alike(receipt.completeTx, during);
    t.ok(receipt.proof?.length, 'validator returns a publication proof in epoch 0');
    await confirm();
    t.alike(await admin.state.getSigned(inEpochZero.hash), during, 'first submission in epoch 0 succeeds');

    const control = transferRequest(await applyStateMessageFactory(sender, config).buildPartialTransferOperationMessage(
        sender.address, recipient.address, $TNK(1n), genesis, 'buffer'
    ), encodeApplyOperation);
    const epochOne = await buildFirstEpoch(network);
    const delayed = await validate(queued);
    const pending = commits.registerPendingCommit(queued.hash).catch(error => error);
    pool.addTransaction(queued.hash, delayed);
    t.ok(pool.hasTransaction(queued.hash), 'validator queues a legacy transfer in epoch 0');

    await append(admin, epochOne);
    await confirm();
    const first = await admin.state.getEpoch(1n);
    t.ok(first && !first.equals(genesis), 'epoch 1 issues a new TXV');
    await assertWindow(t, network, 1n, first, genesis);

    const length = validator.base.local.length;
    await expectSharedValidatorError(t, () => validate(late), NetworkResultCode.RESULT_CODE_TX_EXPIRED);
    await pool.worker(() => {});
    t.ok((await pending) instanceof TransactionPoolExpiredError, 'queued transfer expires before publication');
    t.absent(pool.hasTransaction(queued.hash));
    t.is(validator.base.local.length, length, 'expired transfers never reach the writer log');

    const valid = await validate(control);
    await append(validator, valid);
    await confirm();
    t.alike(await admin.state.getSigned(control.hash), valid, 'a genesis TXV still works in epoch 1');
    const hashes = await signedHashes(admin.base);
    for (const { state, base } of peers) {
        t.alike(await signedHashes(base), hashes, 'signed system and view agree');
        t.alike(await state.getSigned(tro.tx.toString('hex')), original, 'pre-fork transfer is preserved');
        t.is(await state.getSigned(late.hash), null);
        t.is(await state.getSigned(queued.hash), null);
        const writer = await state.getNodeEntry(validator.wallet.address);
        t.ok(writer.isWriter && !writer.isIndexer);
        t.alike(writer.stakedBalance, validatorBefore.stakedBalance, 'no validator penalty');
        const from = await state.getNodeEntry(sender.address);
        const to = await state.getNodeEntry(recipient.address);
        t.is(bufferToBigInt(from.balance), bufferToBigInt($TNK(95n)) - 5n * bufferToBigInt(FEE));
        t.alike(to.balance, $TNK(105n), 'exactly five transfers settled');
    }
});
