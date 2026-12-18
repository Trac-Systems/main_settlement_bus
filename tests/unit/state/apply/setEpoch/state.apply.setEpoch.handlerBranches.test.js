import { test } from 'brittle';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { CustomEventType, EntryType } from '../../../../../src/utils/constants.js';
import {
    encodeEpochProofV1,
    encodeApplyOperation,
    safeDecodeEpochProofV1,
    decodeEpochRecord,
    encodeEpochRecord
} from '../../../../../src/codecs/apply/applyOperationCodec.js';
import {
    VDF_DIFFICULTY,
    buildSetEpochPayload,
    decodeSetEpochPayload,
    getEpochHash,
    appendAndUpdate,
    setupSetEpochScenario
} from './setEpochScenarioHelpers.js';
import {
    appendCapturingEpochEvents,
    appendWithEpochProofEncodingFailure,
    appendWithEpochRecordEncodingFailure,
    appendWithEpochRecordHashFailure,
    applyRejectedEpoch,
    changedViewKeys,
    expectedEpochWrites,
    snapshotEpochLedger,
    snapshotView
} from './setEpochHandlerBranchTestHelpers.js';

const isBareRuntime = typeof globalThis.Bare !== 'undefined';
const nodeOnlyTest = isBareRuntime ? test.skip : test;

test('State.apply SET_EPOCH rejects malformed nested proof bytes without epoch side effects', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const operation = decodeSetEpochPayload(payload);
    operation.seo.data = b4a.from([0xff]);

    await applyRejectedEpoch(
        t,
        context,
        encodeApplyOperation(operation),
        'undecodable epoch data'
    );
});

test('State.apply SET_EPOCH rejects unsupported epoch schema version without epoch side effects', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const operation = decodeSetEpochPayload(payload);
    operation.seo.sv = b4a.from([0xff]);

    await applyRejectedEpoch(
        t,
        context,
        encodeApplyOperation(operation),
        'unsupported epoch schema version'
    );
});

test('State.apply SET_EPOCH rejects decoded V1 data that fails schema validation', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const operation = decodeSetEpochPayload(payload);
    operation.seo.data = encodeEpochProofV1({
        pd: b4a.from([0xff]),
        app: []
    });

    await applyRejectedEpoch(
        t,
        context,
        encodeApplyOperation(operation),
        'schema-invalid V1 epoch data'
    );
});

test('State.apply SET_EPOCH rejects mismatched VDF parameters without epoch side effects', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, {
        approverNodes: [],
        vdfDifficulty: VDF_DIFFICULTY + 1
    });
    await applyRejectedEpoch(
        t,
        context,
        payload,
        'mismatched VDF parameters'
    );
});

test('State.apply SET_EPOCH rejects a proposer that is not a registered indexer', async t => {
    const context = await setupSetEpochScenario(t);
    const previousEpochHash = await getEpochHash(context.adminBootstrap.base, 0n);
    const payload = await buildSetEpochPayload(context, {
        proposerNode: context.peers[1],
        approverNodes: [],
        previousEpochHash
    });

    await applyRejectedEpoch(t, context, payload, 'unregistered proposer');
});

test('State.apply SET_EPOCH rejects a cryptographically invalid VDF without epoch side effects', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, {
        approverNodes: [],
        challengeOverride: b4a.alloc(32, 0xff)
    });

    await applyRejectedEpoch(t, context, payload, 'invalid VDF proof');
});

test('State.apply SET_EPOCH success changes exactly the pointer, forward hash, and reverse proof record', async t => {
    const context = await setupSetEpochScenario(t);
    const base = context.adminBootstrap.base;
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const expected = await expectedEpochWrites(payload);
    const before = await snapshotView(base);

    const events = await appendCapturingEpochEvents(context, payload);
    const after = await snapshotView(base);

    t.alike(
        changedViewKeys(before, after),
        [EntryType.EPOCH_CURRENT, expected.forwardKey, expected.reverseKey].sort(),
        'SET_EPOCH changes exactly its three ledger keys'
    );

    const currentEpochEntry = await base.view.get(EntryType.EPOCH_CURRENT);
    const forwardEntry = await base.view.get(expected.forwardKey);
    const reverseEntry = await base.view.get(expected.reverseKey);
    t.ok(b4a.equals(currentEpochEntry?.value, expected.currentEpoch), 'current epoch stores canonical uint64 bytes');
    t.ok(b4a.equals(forwardEntry?.value, expected.recordHash), 'forward record stores the hash of the complete versioned record');
    t.ok(b4a.equals(reverseEntry?.value, expected.encodedRecord), 'reverse record stores the version and canonical proof with approvals');
    t.ok(b4a.equals(await tracCryptoApi.hash.blake3Safe(reverseEntry.value), forwardEntry.value), 'forward and reverse records are cryptographically linked');

    const storedRecord = decodeEpochRecord(reverseEntry.value);
    t.alike(storedRecord.sv, b4a.from([1]), 'stored record preserves its own proof format version');
    const decodedStoredProof = safeDecodeEpochProofV1(storedRecord.data);
    const submittedOperation = decodeSetEpochPayload(payload);
    const submittedEpochProof = safeDecodeEpochProofV1(submittedOperation.seo.data);
    t.ok(decodedStoredProof, 'stored epoch proof decodes');
    t.ok(submittedEpochProof, 'submitted epoch proof decodes');
    t.ok(b4a.equals(decodedStoredProof.pd, submittedEpochProof.pd), 'stored proof data is byte-exact');
    t.alike(decodedStoredProof.app, submittedEpochProof.app, 'stored approvals are byte-exact and keep their order');
    t.is(events.length, 1, 'success emits EPOCH_CREATED once');
});

test('State.apply SET_EPOCH canonicalizes inner protobuf bytes before encoding and hashing the stored record', async t => {
    const context = await setupSetEpochScenario(t);
    const base = context.adminBootstrap.base;
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const expected = await expectedEpochWrites(payload);
    const operation = decodeSetEpochPayload(payload);
    // Unknown field 15 changes the incoming bytes without changing the decoded V1 proof.
    operation.seo.data = b4a.concat([operation.seo.data, b4a.from([0x78, 0x01])]);
    t.alike(safeDecodeEpochProofV1(operation.seo.data), safeDecodeEpochProofV1(expected.encodedProof),
        'noncanonical bytes decode to the original signed proof and approvals');
    const noncanonicalRecordHash = await tracCryptoApi.hash.blake3Safe(encodeEpochRecord(operation.seo));
    t.absent(b4a.equals(noncanonicalRecordHash, expected.recordHash), 'hashing the unnormalized data would produce a different record hash');

    const events = await appendCapturingEpochEvents(context, encodeApplyOperation(operation));

    t.alike((await base.view.get(expected.forwardKey))?.value, expected.recordHash,
        'the accepted epoch uses the same hash as canonical input');
    t.alike((await base.view.get(expected.reverseKey))?.value, expected.encodedRecord,
        'the stored record contains canonical inner bytes, without the unknown field');
    t.is(await base.view.get(EntryType.EPOCH_HASH + noncanonicalRecordHash.toString('hex')), null,
        'the noncanonical record is never stored');
    t.is(events.length, 1, 'the normalized epoch is accepted once');
});

test('State.apply SET_EPOCH commits when an EPOCH_CREATED listener throws', async t => {
    const context = await setupSetEpochScenario(t);
    const base = context.adminBootstrap.base;
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const expected = await expectedEpochWrites(payload);

    let notified = false;
    context.adminBootstrap.state.once(CustomEventType.EPOCH_CREATED, () => {
        notified = true;
        throw new Error('injected EPOCH_CREATED listener failure');
    });
    await appendAndUpdate(base, payload);
    await context.adminBootstrap.state.handleViewUpdate(base.view.core.length, base.view);
    t.ok(notified, 'the throwing listener received the signed epoch');

    const currentEpochEntry = await base.view.get(EntryType.EPOCH_CURRENT);
    const forwardEntry = await base.view.get(expected.forwardKey);
    const reverseEntry = await base.view.get(expected.reverseKey);
    t.ok(b4a.equals(currentEpochEntry?.value, expected.currentEpoch), 'current epoch still commits');
    t.ok(b4a.equals(forwardEntry?.value, expected.recordHash), 'forward epoch record still commits');
    t.ok(b4a.equals(reverseEntry?.value, expected.encodedRecord), 'reverse epoch record still commits');
});

test('State.apply SET_EPOCH isolates persisted state from EPOCH_CREATED payload mutations', async t => {
    const context = await setupSetEpochScenario(t);
    const base = context.adminBootstrap.base;
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const expected = await expectedEpochWrites(payload);
    let emittedEpoch = null;

    context.adminBootstrap.state.once(CustomEventType.EPOCH_CREATED, ({ epoch }) => {
        emittedEpoch = epoch;
        epoch.fill(0xff);
    });
    await appendAndUpdate(base, payload);
    await context.adminBootstrap.state.handleViewUpdate(base.view.core.length, base.view);

    const currentEpochEntry = await base.view.get(EntryType.EPOCH_CURRENT);
    const forwardEntry = await base.view.get(expected.forwardKey);
    const reverseEntry = await base.view.get(expected.reverseKey);
    t.ok(
        emittedEpoch && b4a.equals(emittedEpoch, b4a.alloc(8, 0xff)),
        'listener mutates the emitted buffer'
    );
    t.ok(b4a.equals(currentEpochEntry?.value, expected.currentEpoch), 'current epoch remains canonical');
    t.ok(b4a.equals(forwardEntry?.value, expected.recordHash), 'forward epoch record remains correct');
    t.ok(b4a.equals(reverseEntry?.value, expected.encodedRecord), 'reverse epoch record remains correct');
});

nodeOnlyTest('State.apply SET_EPOCH inner proof encoding failure leaves all epoch records atomic and emits no event', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const before = await snapshotEpochLedger(context.adminBootstrap.base);
    const { events, injected } = await appendWithEpochProofEncodingFailure(context, payload);
    const after = await snapshotEpochLedger(context.adminBootstrap.base);

    t.ok(injected, 'inner epoch-proof encoding failure was injected');
    t.alike(after, before, 'encoding failure leaves pointer and forward/reverse records unchanged');
    t.is(events.length, 0, 'encoding failure does not emit EPOCH_CREATED');
});

nodeOnlyTest('State.apply SET_EPOCH record encoding failure leaves the entire view unchanged and emits no event', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const before = await snapshotView(context.adminBootstrap.base);
    const { events, injected } = await appendWithEpochRecordEncodingFailure(context, payload);

    t.ok(injected, 'outer versioned record encoding failure was injected');
    t.alike(await snapshotView(context.adminBootstrap.base), before, 'record encoding failure causes no partial writes');
    t.is(events.length, 0, 'record encoding failure does not emit EPOCH_CREATED');
});

nodeOnlyTest('State.apply SET_EPOCH final hash failure leaves all epoch records atomic and emits no event', async t => {
    const context = await setupSetEpochScenario(t);
    const payload = await buildSetEpochPayload(context, { approverNodes: [] });
    const before = await snapshotEpochLedger(context.adminBootstrap.base);
    const { events, injected } = await appendWithEpochRecordHashFailure(context, payload);
    const after = await snapshotEpochLedger(context.adminBootstrap.base);

    t.ok(injected, 'hash failure for the complete versioned record was injected');
    t.alike(after, before, 'hash failure leaves pointer and forward/reverse records unchanged');
    t.is(events.length, 0, 'hash failure does not emit EPOCH_CREATED');
});
