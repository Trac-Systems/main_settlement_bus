import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import tracCryptoApi from 'trac-crypto-api';
import { prepareOperation } from './common/prepareOperation.js';
import { sharedApply } from '../../../../src/core/state/contracts/SharedApply.js';
import nodeEntry from '../../../../src/core/state/utils/nodeEntry.js';
import { $TNK, BALANCE_FEE, BALANCE_TO_STAKE, BALANCE_ZERO, toBalance } from '../../../../src/core/state/utils/balance.js';
import PartialOperationValidator from '../../../../src/core/network/protocols/validators/shared/validators/PartialOperationValidator.js';
import { safeDecodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { Status } from '../../../../src/core/state/utils/transaction.js';
import { InvalidTxvStateError } from '../../../../src/core/state/utils/transactionValidity.js';
import { EntryType, NetworkResultCode } from '../../../../src/utils/constants.js';
import { createWallet } from '../../../helpers/autobaseTestHelpers.js';
import { keepBareAliveForVdf } from '../../../helpers/vdf.js';
import { config } from '../../../helpers/config.js';
import { setupStateNetwork } from '../../../helpers/StateNetworkFactory.js';
import { expectSharedValidatorError } from '../../network/utils/sharedValidatorTestUtils.js';
import { createStateApi } from '../api/stateApiTestHelpers.js';
import { buildAddAdminRequesterPayload } from './addAdmin/addAdminScenarioHelpers.js';
import { initializeBalances } from './common/commonScenarioHelper.js';
import { buildSetGenesisEpochPayload } from './setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { buildSetEpochPayload } from './setEpoch/setEpochScenarioHelpers.js';
import { buildTransferPayload, DEFAULT_INITIAL_BALANCE, setupTransferScenario } from './transfer/transferScenarioHelpers.js';

const genesisOptions = { difficulty: 1, discriminantBitSize: 1024 };
const SharedApply = sharedApply(class {});

function buildEpoch(network, epoch) {
    return buildSetEpochPayload(network, {
        epoch,
        approverNodes: [],
        vdfDifficulty: genesisOptions.difficulty,
        vdfDiscriminantSize: genesisOptions.discriminantBitSize
    });
}

function transferHash(payload) {
    return safeDecodeApplyOperation(payload).tro.tx.toString('hex');
}

function postGenesisSystem(t) {
    return {
        get indexers() {
            t.fail('Unexpected indexer read after genesis');
            return [];
        }
    };
}

function postGenesisReaders(t, view) {
    const { state, base } = createStateApi();
    base.system = postGenesisSystem(t);
    const snapshot = () => ({ ...view, close: async () => {} });
    base.view.checkout = snapshot;
    base.view.snapshot = snapshot;
    return { state, base, contract: new SharedApply() };
}

async function assertInvalidWindow(t, view, txv) {
    const { state, base, contract } = postGenesisReaders(t, view);
    await t.exception(() => state.getTxvWindow(), /Invalid TXV window/);
    t.is(await contract._getTxvWindowApply(view, base), null);
    const result = await contract._validateTxvApply(txv, view, base);
    t.alike(result, { status: Status.FAILURE, changes: [], reason: 'Invalid transaction validity state.' });
}

async function assertTxvWindow(t, state, expected) {
    const contract = new SharedApply();
    t.alike(await state.getTxvWindow(), expected, 'StateApi reads the expected TXVs');
    t.alike(await contract._getTxvWindowApply(state.base.view, state.base), expected, 'apply reads the expected TXVs');
}

async function setupTxvNetwork(t) {
    keepBareAliveForVdf(t);
    const network = await setupStateNetwork({
        nodes: 2,
        useStateBase: true,
        seedIndexers: false,
        stateOptions: { enableTxApplyLogs: false, enableErrorApplyLogs: false }
    });
    t.teardown(() => network.teardown());

    const { state } = network.adminBootstrap;
    const senderPeer = network.peers[1];
    const recipientPeer = { wallet: await createWallet() };
    const transfer = txValidity => buildTransferPayload(network, {
        senderPeer,
        recipientPeer,
        validatorPeer: network.adminBootstrap,
        txValidity,
        amount: $TNK(1n)
    });

    await state.append(null);
    await state.append(await buildAddAdminRequesterPayload(network));
    await initializeBalances(network, [[senderPeer.wallet.address, DEFAULT_INITIAL_BALANCE]]);
    return { network, senderPeer, transfer };
}

async function checkPublicationReceipts(t, state, expired, previous, current) {
    const batch = [expired, previous, current];
    const hashes = batch.map(transferHash);
    const start = state.base.local.length;
    const receipts = await state.appendWithProofOfPublication(batch, hashes, { checkTxv: true });
    const published = receipts.slice(1);

    t.alike(receipts[0], { txHash: hashes[0], expired: true });
    t.alike(published.map(receipt => receipt.blockNumber), [start, start + 1]);
    t.ok(published.every(receipt => receipt.proof && !receipt.proofError));
    t.is(state.base.local.length, start + 2);

    const retry = await state.appendWithProofOfPublication([expired], [hashes[0]], { checkTxv: true });
    t.alike(retry, [receipts[0]]);
    t.is(state.base.local.length, start + 2);
}

test('TXV activates at genesis, expires after two epochs and replays identically', async t => {
    const { network, senderPeer, transfer } = await setupTxvNetwork(t);
    const { state, wallet } = network.adminBootstrap;
    const recorded = (payload, reader = state) => reader.getSigned(transferHash(payload));
    const validator = new PartialOperationValidator(state, wallet.address, config);

    const legacy = await state.getIndexerSequenceState();
    t.alike(await state.getCurrentTxv(), legacy);
    await assertTxvWindow(t, state, { current: legacy, previous: null });
    t.is(await state.get('/txv/window'), null);

    // The genesis operation changes the accepted TXVs within a single apply batch.
    const init = await buildSetGenesisEpochPayload(network, genesisOptions);
    const plan = await prepareOperation(network.adminBootstrap, init);
    const genesis = plan.changes.find(change => change.key === EntryType.EPOCH + '0').value;
    const before = await transfer(legacy);
    const after = await transfer(legacy);
    const tooEarly = await transfer(genesis);
    const immediate = await transfer(genesis);
    await state.append([before, tooEarly, init, after, immediate]);
    await state.refresh();
    t.alike(await recorded(before), before);
    t.is(await recorded(tooEarly), null);
    t.alike(await recorded(after), after, 'last legacy TXV survives genesis');
    t.alike(await recorded(immediate), immediate, 'new TXV is effective in the same batch');
    t.alike(await state.getEpoch(0n), genesis);
    t.alike(await state.getCurrentTxv(), genesis);
    t.is(await state.get('/txv/window'), null);
    await assertTxvWindow(t, state, { current: genesis, previous: legacy });

    // Epoch one expires the last pre-genesis TXV.
    const expired = await transfer(legacy);
    const valid = await transfer(genesis);
    const delayed = await transfer(genesis);
    await validator.validateTransactionValidity(safeDecodeApplyOperation(expired));
    await state.append(await buildEpoch(network, 1n));
    await state.refresh();
    const first = await state.getCurrentTxv();
    t.absent(b4a.equals(first, genesis));
    t.alike(first, await state.getEpoch(1n));
    await assertTxvWindow(t, state, { current: first, previous: genesis });
    await validator.validateTransactionValidity(safeDecodeApplyOperation(valid));
    await expectSharedValidatorError(
        t,
        () => validator.validateTransactionValidity(safeDecodeApplyOperation(expired)),
        NetworkResultCode.RESULT_CODE_TX_EXPIRED,
        'expired'
    );

    const current = await transfer(first);
    await checkPublicationReceipts(t, state, expired, valid, current);

    // The delayed transfer still carries the genesis TXV when epoch two arrives.
    await state.append([await buildEpoch(network, 2n), delayed]);
    await state.refresh();
    t.is(await recorded(delayed), null, 'second transition expires TXV within this batch');
    t.alike(await recorded(valid), valid);
    t.alike(await recorded(current), current);
    t.is(await recorded(expired), null);
    await assertTxvWindow(t, state, { current: await state.getEpoch(2n), previous: first });
    t.is(await state.get('/txv/window'), null);

    // The second peer replays the full history after both epoch changes.
    const reader = senderPeer.state;
    t.is(await reader.getCurrentEpoch(), null);
    await network.sync();
    t.alike(await reader.getTxvWindow(), await state.getTxvWindow());
    for (const payload of [before, after, tooEarly, immediate, delayed, expired, valid, current]) {
        t.alike(await recorded(payload, reader), await recorded(payload));
    }
    t.alike(await reader.getNodeEntry(senderPeer.wallet.address), await state.getNodeEntry(senderPeer.wallet.address));
});

test('State.apply charges a regular writer for a legacy transfer outside both accepted TXVs', async t => {
    keepBareAliveForVdf(t);
    const network = await setupTransferScenario(t);
    const { validatorPeer, senderPeer } = network.transferScenario;
    const transfer = await buildTransferPayload(network);
    const admin = network.adminBootstrap.base;

    await admin.append(await buildSetGenesisEpochPayload(network, genesisOptions));
    await admin.update();
    await admin.append(await buildEpoch(network, 1n));
    await admin.update();
    await network.sync();

    const { base } = validatorPeer;
    const readWriter = async () => {
        const entry = await base.view.get(validatorPeer.wallet.address);
        return nodeEntry.decode(entry.value);
    };
    const before = await readWriter();
    const sender = await base.view.get(senderPeer.wallet.address);
    t.ok(before.isWriter && !before.isIndexer);
    t.alike(before.stakedBalance, BALANCE_TO_STAKE.value);

    await base.append(transfer);
    await base.update();
    const after = await readWriter();
    t.is(await base.view.get(transferHash(transfer)), null);
    t.alike((await base.view.get(senderPeer.wallet.address)).value, sender.value);
    t.ok(after.isWhitelisted && !after.isWriter && !after.isIndexer);
    t.alike(after.stakedBalance, BALANCE_ZERO.value);
    t.alike(after.balance, toBalance(before.balance).add(BALANCE_TO_STAKE.sub(BALANCE_FEE)).value);
});

test('Before genesis StateApi uses blake3 and apply uses blake3Safe on the same ordered keys', async t => {
    const contract = new SharedApply();
    const { state, base } = createStateApi();
    base.view.core.signedLength = base.view.core.length;
    const keys = [b4a.alloc(32, 2), b4a.alloc(32, 1)];
    base.system.indexers = keys.map(key => ({ key }));
    const hash = sinon.stub(tracCryptoApi.hash, 'blake3').callThrough();
    const safeHash = sinon.stub(tracCryptoApi.hash, 'blake3Safe').callThrough();
    try {
        const current = await state.getIndexerSequenceState();
        t.alike(await state.getCurrentTxv(), current);
        t.absent(base.view.snapshot.called, 'a fully signed view needs no second read');
        t.alike(await state.getTxvWindow(), { current, previous: null });
        t.ok(hash.calledThrice && hash.alwaysCalledWithExactly(b4a.concat(keys)));
        t.absent(safeHash.called);

        hash.rejects(new Error('Indexer hash failed'));
        await t.exception(() => state.getCurrentTxv(), /Indexer hash failed/);
        await t.exception(() => state.getTxvWindow(), /Indexer hash failed/);
        t.ok(base.view.checkout.lastCall.returnValue.close.calledOnce);
        t.ok(base.view.snapshot.lastCall.returnValue.close.calledOnce);
        hash.resetHistory();
        safeHash.onFirstCall().resolves(b4a.alloc(0));
        const validate = () => contract._validateTxvApply(current, base.view, base);
        t.alike(await validate(), { status: Status.FAILURE, changes: [], reason: 'Invalid transaction validity state.' });
        t.is(await validate(), null, 'the next check accepts the same TXV');
        t.ok(safeHash.calledTwice && safeHash.alwaysCalledWithExactly(b4a.concat(keys)));
        t.absent(hash.called, 'apply never calls blake3 directly');
    } finally {
        safeHash.restore();
        hash.restore();
    }
});

test('TXV reads uint64 epoch hashes from one view and never falls back to live membership after genesis', async t => {
    const epoch = 0xffffffffffffffffn;
    const values = new Map([
        [EntryType.EPOCH_CURRENT, new Uint8Array(8).fill(0xff)],
        [EntryType.EPOCH + epoch, b4a.alloc(32, 1)],
        [EntryType.EPOCH + (epoch - 1n), b4a.alloc(32, 2)]
    ]);
    const view = { get: async key => values.has(key) ? { value: values.get(key) } : null };
    const { state, base, contract } = postGenesisReaders(t, view);
    const current = values.get(EntryType.EPOCH + epoch);
    const expected = { current, previous: b4a.alloc(32, 2) };

    t.alike(await state.getTxvWindow(), expected);
    t.alike(await contract._getTxvWindowApply(view, base), expected);
    values.delete(EntryType.EPOCH + (epoch - 1n));
    t.alike(await state.getCurrentTxv(), current);
    await assertInvalidWindow(t, view, current);
    values.set(EntryType.EPOCH + epoch, b4a.alloc(31));
    await assertInvalidWindow(t, view, current);
    await t.exception(() => state.getCurrentTxv(), /Invalid current TXV/);
    values.set(EntryType.EPOCH_CURRENT, b4a.alloc(1));
    await assertInvalidWindow(t, view, current);
    await t.exception(() => state.getCurrentTxv(), /Invalid current TXV/);
});

function genesisBatch(current) {
    return {
        version: 12,
        get: async key => {
            if (key === EntryType.EPOCH_CURRENT) return { value: b4a.alloc(8) };
            if (key === EntryType.EPOCH + '0') return { value: current };
            if (key === EntryType.CONSENSUS_CONFIG_RECORD + '0') return { seq: 11 };
            return null;
        },
        getBySeq: async () => ({ key: 'other', value: b4a.alloc(0) })
    };
}

test('Epoch zero requires the validated genesis transaction to recover the previous TXV', async t => {
    const current = b4a.alloc(32);
    const view = genesisBatch(current);
    await assertInvalidWindow(t, view, current);
    view.version++;
    await assertInvalidWindow(t, view, current);
    view.getBySeq = async () => null;
    await assertInvalidWindow(t, view, current);
});

test('TXV validation propagates failed batch reads', async t => {
    const contract = new SharedApply();
    const current = b4a.alloc(32);
    const batch = genesisBatch(current);
    batch.version++;
    batch.getBySeq = async () => { throw new Error('Receipt read failed.'); };
    const base = { system: postGenesisSystem(t) };
    const validate = () => contract._validateTxvApply(current, batch, base);
    await t.exception(validate, /Receipt read failed/);

    // A read rejection must propagate even when its error type matches a TXV validation error.
    batch.get = async () => { throw new InvalidTxvStateError('Epoch read failed.'); };
    await t.exception(validate, /Epoch read failed/);
});
