import test from 'brittle';
import b4a from 'b4a';
import { EntryType } from '../../../../src/utils/constants.js';
import { uint16ToBuffer, uint32ToBuffer, uint64ToBuffer } from '../../../../src/utils/buffer.js';
import { encodeConsensusConfig } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { encodeVdfConfig } from '../../../../src/codecs/consensus/v1/vdfConfigCodec.js';
import { EpochAppendOutcome } from '../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionState.js';
import { setupStateNetwork } from '../../../helpers/StateNetworkFactory.js';
import { buildAddAdminRequesterPayload } from '../apply/addAdmin/addAdminScenarioHelpers.js';
import { buildSetGenesisEpochPayload } from '../apply/setGenesisEpoch/setGenesisEpochScenarioHelpers.js';
import { createStateApi } from './stateApiTestHelpers.js';

test('StateApi switches TXV at signed genesis and ignores pending epoch and indexer changes', async t => {
    const { state, base, view, signed, unsigned } = createStateApi();
    const genesis = b4a.alloc(32, 1);
    const next = b4a.alloc(32, 2);
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(0n));
    unsigned.set(EntryType.EPOCH + '0', genesis);
    t.alike(await state.getCurrentTxv(), await state.getIndexerSequenceState());

    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(0n));
    signed.set(EntryType.EPOCH + '0', genesis);
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    unsigned.set(EntryType.EPOCH + '1', next);
    base.system.indexers = [{ key: b4a.alloc(32, 7) }];
    t.alike(await state.getCurrentTxv(), genesis);
    const checkout = view.checkout.lastCall.returnValue;
    t.alike(checkout.get.args, [[EntryType.EPOCH_CURRENT], [EntryType.EPOCH + '0']]);
    t.ok(checkout.close.calledOnce);

    view.core.signedLength++;
    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    signed.set(EntryType.EPOCH + '1', next);
    t.alike(await state.getCurrentTxv(), next);
    t.ok(view.checkout.lastCall.calledWithExactly(view.core.signedLength));
    t.alike(view.checkout.lastCall.returnValue.get.args, [[EntryType.EPOCH_CURRENT], [EntryType.EPOCH + '1']]);
});

test('StateApi closes the signed checkout and reports missing epoch data without falling back to indexer TXV', async t => {
    const { state, view, signed } = createStateApi();
    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(1n));
    await t.exception(() => state.getCurrentTxv(), /missing epoch hash for 1/);
    t.ok(view.checkout.firstCall.returnValue.close.calledOnce);
});

test('StateApi distinguishes an absent epoch, genesis and an unsigned epoch above the safe integer range', async t => {
    const { state, signed, unsigned } = createStateApi();
    t.is(await state.getCurrentEpoch(), null);
    t.is(await state.getCurrentEpochUnsigned(), null);
    await t.exception(() => state.requireCurrentEpoch(), /Genesis epoch has not been set/);

    const latest = (1n << 64n) - 1n;
    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(0n));
    unsigned.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(latest));
    t.is(await state.requireCurrentEpoch(), 0n);
    t.is(await state.getCurrentEpochUnsigned(), latest);
    signed.set(EntryType.EPOCH_CURRENT, uint64ToBuffer(latest));
    t.is(await state.requireCurrentEpoch(), latest);
    unsigned.set(EntryType.EPOCH_CURRENT, b4a.alloc(7));
    t.is(await state.getCurrentEpochUnsigned(), null);
});

test('StateApi resolves numeric, string and bigint epoch ids against signed history', async t => {
    const { state, signed } = createStateApi();
    await t.exception(() => state.getEpoch(), /epoch id is required/);
    await t.exception(() => state.getEpoch(null), /epoch id is required/);
    await t.exception.all(() => state.getEpoch('invalid'), /BigInt/);
    t.is(await state.getEpoch(7), null);
    for (const id of [7n, '7']) {
        await t.exception(() => state.requireEpoch(id), /epoch 7.*does not exist/);
    }

    const hash = b4a.alloc(32, 0x11);
    signed.set(EntryType.EPOCH + '7', hash);
    for (const id of [7, 7n, '007']) t.alike(await state.requireEpoch(id), hash);
    const large = 9007199254740993n;
    signed.set(EntryType.EPOCH + large, hash);
    t.alike(await state.getEpoch(large.toString()), hash);
});

test('StateApi accepts binary and hex proof identifiers and reports a missing hash in hex', async t => {
    const { state, signed } = createStateApi();
    const hash = b4a.alloc(32, 0xab);
    const hex = hash.toString('hex');
    const record = b4a.from('encoded epoch');
    await t.exception(() => state.getEpochProof(null), /epoch hash is required/);
    signed.set(hex, b4a.from('unrelated transaction'));
    t.is(await state.getEpochProof(hash), null);
    for (const id of [hash, hex]) {
        await t.exception(() => state.requireEpochProof(id), new RegExp(hex + '.*does not exist'));
    }
    signed.set(EntryType.EPOCH_HASH + hex, record);
    for (const id of [hash, hex]) t.alike(await state.requireEpochProof(id), record);
});

function encodeConfig(difficulty, version = 1) {
    return encodeConsensusConfig({
        sv: b4a.from([version]),
        cd: encodeVdfConfig({
            difficulty: uint32ToBuffer(difficulty),
            discriminantBitSize: uint16ToBuffer(2048),
        }),
    });
}

test('StateApi reads the consensus config selected by each view and releases the unsigned snapshot', async t => {
    const { state, view, signed, unsigned } = createStateApi();
    signed.set(EntryType.CONSENSUS_CONFIG_CURRENT, uint32ToBuffer(0));
    signed.set(EntryType.CONSENSUS_CONFIG_RECORD + '0', encodeConfig(100));
    unsigned.set(EntryType.CONSENSUS_CONFIG_CURRENT, uint32ToBuffer(257));
    unsigned.set(EntryType.CONSENSUS_CONFIG_RECORD + '257', encodeConfig(200));
    t.alike(await state.requireSignedConsensusConfig(), {
        schemaVersion: 1, configData: { difficulty: 100, discriminantBitSize: 2048 },
    });
    t.alike(await state.getUnsignedConsensusConfig(), {
        schemaVersion: 1, configData: { difficulty: 200, discriminantBitSize: 2048 },
    });
    t.ok(view.snapshot.calledOnce);
    const snapshot = view.snapshot.firstCall.returnValue;
    t.alike(snapshot.get.args, [[EntryType.CONSENSUS_CONFIG_CURRENT], [EntryType.CONSENSUS_CONFIG_RECORD + '257']]);
    t.ok(snapshot.close.calledOnce);
});

for (const mode of ['signed', 'unsigned']) {
    test('StateApi handles missing and invalid ' + mode + ' consensus records', async t => {
        const { state, signed, unsigned, view } = createStateApi();
        const isSigned = mode === 'signed';
        const records = isSigned ? signed : unsigned;
        const read = () => isSigned ? state.getSignedConsensusConfig() : state.getUnsignedConsensusConfig();
        t.is(await read(), null);
        if (isSigned) await t.exception(() => state.requireSignedConsensusConfig(), /config is not initialized/);

        for (const pointer of ['abcd', b4a.alloc(3), b4a.alloc(5)]) {
            records.set(EntryType.CONSENSUS_CONFIG_CURRENT, pointer);
            await t.exception(read, /Invalid current consensus config pointer/);
        }
        records.set(EntryType.CONSENSUS_CONFIG_CURRENT, uint32ToBuffer(42));
        await t.exception(read, /config record 42 does not exist/);
        records.set(EntryType.CONSENSUS_CONFIG_RECORD + '42', encodeConfig(100, 255));
        await t.exception(read, /Unsupported consensus config schema version.*255/);

        const open = isSigned ? view.checkout : view.snapshot;
        for (const session of open.returnValues) t.ok(session.close.calledOnce, 'released the view after reading');
    });
}

test('StateApi reads the appender context and outcome from a real signed genesis checkpoint', async t => {
    const network = await setupStateNetwork({
        nodes: 1, useStateBase: true, seedIndexers: false, stateOptions: { enableTxApplyLogs: false },
    });
    t.teardown(() => network.teardown());
    const { state, wallet } = network.adminBootstrap;
    await state.append(null);
    await state.append(await buildAddAdminRequesterPayload(network));
    await state.append(await buildSetGenesisEpochPayload(network));
    await state.refresh();

    const writerKey = state.writingKey.toString('hex');
    const context = await state.getEpochAppenderSelectionContext();
    t.is(context.targetEpoch, '1');
    t.is(context.parentHash, (await state.requireEpoch(0n)).toString('hex'));
    t.alike(context.members, [{ writerKey, publicKey: wallet.publicKey.toString('hex') }]);
    t.alike(context.currentWriterKeys, [writerKey]);
    t.alike(await state.getEpochAppendOutcome(null), { status: EpochAppendOutcome.UNKNOWN });
    t.alike(await state.getEpochAppendOutcome({ writerKey, targetEpoch: '0' }), {
        status: EpochAppendOutcome.EPOCH_ADVANCED,
    });
});

test('StateApi propagates a missing signed epoch checkpoint', async t => {
    const { state } = createStateApi();
    await t.exception(() => state.getEpochAppenderSelectionContext(), /checkpoint is unavailable/);
});
