import { test } from 'brittle';
import b4a from 'b4a';
import {
    appendAndUpdate,
    buildSetEpochPayload,
    decodeSetEpochPayload,
    getCurrentEpoch,
    getEpochHash,
    setupSetEpochScenario
} from './setEpochScenarioHelpers.js';
import { EntryType, CustomEventType } from '../../../../../src/utils/constants.js';
import { MAX_PENDING_EVENTS, StateEventQueue } from '../../../../../src/core/state/StateEventQueue.js';
import { decodeEpochRecord, safeDecodeEpochProofV1 } from '../../../../../src/codecs/apply/applyOperationCodec.js';
import { uint64ToBuffer } from '../../../../../src/utils/buffer.js';

test('State.apply SET_EPOCH: proposer alone satisfies quorum when it is the sole indexer, and commits the epoch', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;

    const events = [];
    adminNode.state.on(CustomEventType.EPOCH_CREATED, event => events.push(event));

    const payload = await buildSetEpochPayload(context, { epoch: 1n, approverNodes: [] });
    await appendAndUpdate(adminNode.base, payload);

    // The test base is separate from State's own Autobase. Drive its signed length explicitly.
    const length = adminNode.base.view.core.length;
    await adminNode.state.handleViewUpdate(length - 1, adminNode.base.view);
    t.alike(events, [], 'an unsigned epoch is not published');
    await adminNode.state.handleViewUpdate(length, adminNode.base.view);
    await adminNode.state.handleViewUpdate(length, adminNode.base.view);
    t.alike(
        events,
        [{ epoch: uint64ToBuffer(1n), proposerAddress: adminNode.wallet.address }],
        'EPOCH_CREATED identifies the signed epoch and proposer once'
    );
    t.is(await getCurrentEpoch(adminNode.base), 1n, 'current epoch advanced to 1');

    const epochHash = await getEpochHash(adminNode.base, 1n);
    t.ok(epochHash, 'epoch 1 hash is stored');

    const storedProof = await adminNode.base.view.get(EntryType.EPOCH_HASH + epochHash.toString('hex'));
    t.ok(storedProof, 'epoch proof is stored under its hash');

    const storedRecord = decodeEpochRecord(storedProof.value);
    t.alike(storedRecord.sv, b4a.from([1]), 'stored epoch record identifies the V1 proof format');
    const decodedStoredProof = safeDecodeEpochProofV1(storedRecord.data);
    const decodedPayload = decodeSetEpochPayload(payload);
    const submittedProof = safeDecodeEpochProofV1(decodedPayload.seo.data);
    t.ok(decodedStoredProof, 'stored epoch proof decodes');
    t.ok(b4a.equals(decodedStoredProof.pd, submittedProof.pd), 'stored proof data matches the submitted proposal');
    t.is(decodedStoredProof.app.length, submittedProof.app.length, 'stored approvals count matches the submitted proposal');
});

test('State.apply SET_EPOCH publishes the latest signed epoch when catching up several batches', async t => {
    const context = await setupSetEpochScenario(t);
    const { state, base, wallet } = context.adminBootstrap;
    const events = [];
    await state.handleViewUpdate(base.view.core.length, base.view);
    state.on(CustomEventType.EPOCH_CREATED, (...args) => events.push(args));
    for (const epoch of [1n, 2n]) {
        await appendAndUpdate(base, await buildSetEpochPayload(context, { epoch }));
    }
    const length = base.view.core.length;
    await Promise.all([state.handleViewUpdate(length, base.view), state.handleViewUpdate(length, base.view)]);
    const second = [{ epoch: uint64ToBuffer(2n), proposerAddress: wallet.address }];
    t.alike(events, [second]);

    // On a jump Autobase installs a signed view without replaying the skipped operations.
    await appendAndUpdate(base, await buildSetEpochPayload(context, { epoch: 3n }));
    const target = base.view.core.length;
    state._stateEventQueue.fastForward(target);
    await state.handleViewUpdate(target, base.view);
    t.alike(events, [
        second,
        [{ epoch: uint64ToBuffer(3n), proposerAddress: wallet.address }],
    ]);
});

test('State.apply SET_EPOCH recovers an evicted notification from the signed epoch proof', async t => {
    const context = await setupSetEpochScenario(t);
    const { state, base, wallet } = context.adminBootstrap;
    const queue = new StateEventQueue({ warn: () => {} });
    state._stateEventQueue = queue;
    queue.clear(base.view.core.length);
    const epochs = [];
    state.on(CustomEventType.EPOCH_CREATED, event => epochs.push(event));
    await appendAndUpdate(base, await buildSetEpochPayload(context, { epoch: 1n }));
    const length = base.view.core.length;
    for (let i = 0; i < MAX_PENDING_EVENTS; i++) {
        queue.enqueue([{ type: CustomEventType.UNWRITABLE }], length + i + 1, length + i);
    }

    await state.handleViewUpdate(length - 1, base.view);
    t.alike(epochs, []);
    await state.handleViewUpdate(length, base.view);
    await state.handleViewUpdate(length, base.view);
    t.alike(epochs, [{ epoch: uint64ToBuffer(1n), proposerAddress: wallet.address }]);
});

test('State.apply SET_EPOCH: rejects a previous_epoch_record_hash mismatch', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;

    const payload = await buildSetEpochPayload(context, {
        epoch: 1n,
        approverNodes: [],
        previousEpochHash: b4a.alloc(32, 0xff)
    });
    await appendAndUpdate(adminNode.base, payload);

    t.is(await getCurrentEpoch(adminNode.base), 0n, 'current epoch remains unchanged on hash mismatch');
});

test('State.apply SET_EPOCH: rejects a tampered proposer signature', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;

    const payload = await buildSetEpochPayload(context, {
        epoch: 1n,
        approverNodes: [],
        proposalSignatureOverride: b4a.alloc(64, 0x11)
    });
    await appendAndUpdate(adminNode.base, payload);

    t.is(await getCurrentEpoch(adminNode.base), 0n, 'current epoch remains unchanged with an invalid signature');
});

test('State.apply SET_EPOCH: ignores a stale epoch proposal without disturbing the committed epoch', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;

    const firstPayload = await buildSetEpochPayload(context, { epoch: 1n, approverNodes: [] });
    await appendAndUpdate(adminNode.base, firstPayload);
    t.is(await getCurrentEpoch(adminNode.base), 1n, 'epoch 1 committed');

    const stalePayload = await buildSetEpochPayload(context, {
        epoch: 1n,
        approverNodes: [],
        previousEpochHash: await getEpochHash(adminNode.base, 0n)
    });
    await appendAndUpdate(adminNode.base, stalePayload);

    t.is(await getCurrentEpoch(adminNode.base), 1n, 'stale re-proposal for epoch 1 is ignored, epoch stays at 1');
});

test('State.apply SET_EPOCH: ignores stale proposals without signature, approval, or VDF verification', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;

    const firstPayload = await buildSetEpochPayload(context, { epoch: 1n, approverNodes: [] });
    await appendAndUpdate(adminNode.base, firstPayload);
    await adminNode.state.handleViewUpdate(adminNode.base.view.core.length, adminNode.base.view);

    let epochCreatedEmitted = false;
    const onEpochCreated = () => { epochCreatedEmitted = true; };
    adminNode.state.once(CustomEventType.EPOCH_CREATED, onEpochCreated);

    const stalePayload = await buildSetEpochPayload(context, {
        epoch: 1n,
        approverNodes: [],
        previousEpochHash: await getEpochHash(adminNode.base, 0n),
        challengeOverride: b4a.alloc(32, 0xff),
        proposalSignatureOverride: b4a.alloc(64, 0x11)
    });
    const { logs, result } = captureApplyErrors(() =>
        appendAndUpdate(adminNode.base, stalePayload)
    );
    await result;
    await adminNode.state.handleViewUpdate(adminNode.base.view.core.length, adminNode.base.view);
    adminNode.state.off(CustomEventType.EPOCH_CREATED, onEpochCreated);

    t.ok(
        logs.some(args => args.some(arg => String(arg).includes('Stale epoch proposal.'))),
        'the stale branch is observed'
    );
    t.absent(
        logs.some(args => args.some(arg => String(arg).includes('Failed to verify proof proposal signature.'))),
        'the invalid stale proposer signature is not verified'
    );
    t.absent(
        logs.some(args => args.some(arg => String(arg).includes('VDF proof is invalid.'))),
        'the invalid stale VDF is not verified'
    );
    t.is(await getCurrentEpoch(adminNode.base), 1n, 'stale proposal does not change the committed epoch');
    t.absent(epochCreatedEmitted, 'stale proposal does not emit EPOCH_CREATED');
});

test('State.apply SET_EPOCH: rejects a proposal that skips ahead of the next expected epoch', async t => {
    const context = await setupSetEpochScenario(t);
    const adminNode = context.adminBootstrap;
    const genesisHash = await getEpochHash(adminNode.base, 0n);

    const payload = await buildSetEpochPayload(context, {
        epoch: 2n,
        approverNodes: [],
        previousEpochHash: genesisHash
    });
    await appendAndUpdate(adminNode.base, payload);

    t.is(await getCurrentEpoch(adminNode.base), 0n, 'current epoch remains unchanged when the proposal skips ahead');
});

function captureApplyErrors(apply) {
    const logs = [];
    const originalConsoleError = console.error;
    console.error = (...args) => logs.push(args);

    const result = Promise.resolve()
        .then(apply)
        .finally(() => {
            console.error = originalConsoleError;
        });

    return { logs, result };
}
