import { hook, test } from 'brittle';
import sinon from 'sinon';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import ValidatorMessageOrchestrator from '../../../../src/core/network/services/ValidatorMessageOrchestrator.js';
import State from '../../../../src/core/state/State.js';
import { EntryType, OperationType, NetworkResultCode } from '../../../../src/utils/constants.js';
import { TransactionExpiryMismatchError } from '../../../../src/utils/errors.js';
import { applyStateMessageFactory } from '../../../../src/messages/state/applyStateMessageFactory.js';
import { addressToBuffer } from '../../../../src/core/state/utils/address.js';
import * as escrowEntryUtils from '../../../../src/core/state/utils/escrowEntry.js';
import { bigIntToBuffer, uint64ToBuffer } from '../../../../src/utils/buffer.js';
import { normalizeDecodedPayloadForJson } from '../../../../src/utils/normalizers.js';
import { createState, DEFAULT_TX_VALIDITY, expectSharedValidatorError } from '../utils/sharedValidatorTestUtils.js';
import { testKeyPair1, testKeyPair2, testKeyPair3 } from '../../../fixtures/apply.fixtures.js';
import { publicKeyToAddress } from '../../../../src/utils/helpers.js';
import { PeerConnectionManagerError } from '../../../../src/core/network/shared/PeerConnectionManager.js';
import { ValidatorPendingRequestServiceTimeoutError } from '../../../../src/core/network/protocols/validators/v1/ValidatorPendingRequestService.js';
import { V1ProtocolError } from '../../../../src/core/network/protocols/validators/v1/V1ProtocolError.js';
import { WalletProvider } from 'trac-wallet';
import { config, overrideConfig } from '../../../helpers/config.js';

async function createWallet(config) {
    return await new WalletProvider(config).fromSecretKey(testKeyPair1.secretKey)
}

const VALIDATOR_KEY = testKeyPair2.publicKey;

const createTransferMessage = (config, wallet) => ({
    type: OperationType.TRANSFER,
    address: wallet.address,
    tro: {
        tx: 'aa'.repeat(32),
        txv: 'bb'.repeat(32),
        in: 'cc'.repeat(32),
        to: publicKeyToAddress(testKeyPair2.publicKey, config),
        am: '00'.repeat(16),
        is: 'dd'.repeat(64),
    },
});

const createValidatorConnectionManager = ({
    preferredProtocol = 'v1',
    sendSingleMessage = sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OK),
    sentCount = 0,
    connectedPeers = [VALIDATOR_KEY],
} = {}) => ({
    connectedPeers: sinon.stub().returns(connectedPeers),
    getConnection: sinon.stub().returns({
        protocolSessions: {
            validator: {
                preferredProtocol,
                supportedProtocols: {
                    LEGACY: 'legacy',
                    V1: 'v1',
                }
            }
        }
    }),
    sendSingleMessage,
    remove: sinon.stub(),
    incrementSentCount: sinon.stub(),
    getSentCount: sinon.stub().returns(sentCount),
});

// A dedicated sandbox instead of sinon's global default one: sinon.stub/sinon.restore()
// operate on shared global state, so another test file's teardown calling sinon.restore()
// while this file's console stubs are still active (or vice versa) can yank them out from
// under each other mid-run. A sandbox's restore() only ever touches its own stubs.
let consoleSandbox;

hook('setup', () => {
    consoleSandbox = sinon.createSandbox();
    consoleSandbox.stub(console, 'log');
    consoleSandbox.stub(console, 'warn');
});

hook('teardown', () => {
    consoleSandbox.restore();
});

for (const preferredProtocol of ['v1', 'legacy']) {
    test(`ValidatorMessageOrchestrator.send ${preferredProtocol} skips a peer promoted to indexer before observer runs`, async t => {
        const indexerKey = testKeyPair3.publicKey;
        const manager = createValidatorConnectionManager({
            preferredProtocol,
            connectedPeers: [indexerKey, VALIDATOR_KEY],
        });
        const state = {
            isValidatorAddress: async address => address === publicKeyToAddress(VALIDATOR_KEY, config),
            waitForUnsigned: async () => true,
        };
        const wallet = await createWallet(config);
        const orchestrator = new ValidatorMessageOrchestrator(manager, state, config, wallet);
        const random = sinon.stub(Math, 'random').returns(0);
        try {
            t.ok(await orchestrator.send(createTransferMessage(config, wallet)));
            t.is(manager.remove.callCount, 1);
            t.is(manager.remove.firstCall.args[0], indexerKey);
            t.is(manager.sendSingleMessage.callCount, 1, 'never sends a request to the indexer');
            t.is(manager.sendSingleMessage.firstCall.args[1], VALIDATOR_KEY);
        } finally {
            random.restore();
        }
    });
}

test('ValidatorMessageOrchestrator.send returns false when every cached peer has lost eligibility', async t => {
    const manager = createValidatorConnectionManager({ connectedPeers: [testKeyPair3.publicKey, VALIDATOR_KEY] });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(manager, { isValidatorAddress: async () => false }, config, wallet);
    t.absent(await orchestrator.send(createTransferMessage(config, wallet)));
    t.is(manager.sendSingleMessage.callCount, 0);
    t.is(manager.remove.callCount, 2);
});

test('ValidatorMessageOrchestrator.send returns false for unsupported protocol', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({ preferredProtocol: 'unknown' });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message, 0);

    t.is(result, false);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 0);
});

test('ValidatorMessageOrchestrator.send V1 matrix: OK -> SUCCESS', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OK),
        sentCount: 0,
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
});

test('ValidatorMessageOrchestrator.send V1 matrix: TIMEOUT -> ROTATE', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TIMEOUT),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, false);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 1);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 0);
});

test('ValidatorMessageOrchestrator.send V1 matrix: TX_ALREADY_PENDING -> NO_ROTATE', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TX_ALREADY_PENDING),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, false);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 0);
});

for (const previous of [false, true]) {
    test(`ValidatorMessageOrchestrator retries a locally valid ${previous ? 'previous' : 'current'} TXV on a different validator`, async t => {
        const wallet = await createWallet(config);
        const message = createTransferMessage(config, wallet);
        const txv = b4a.from(message.tro.txv, 'hex');
        const state = {
            isValidatorAddress: async () => true,
            getTxvWindow: async () => previous
                ? { current: b4a.alloc(32, 1), previous: txv }
                : { current: txv, previous: null },
        };
        const manager = createValidatorConnectionManager({ connectedPeers: [VALIDATOR_KEY, testKeyPair3.publicKey] });
        const send = manager.sendSingleMessage;
        const expired = NetworkResultCode.RESULT_CODE_TX_EXPIRED;
        if (previous) send.onFirstCall().rejects(new V1ProtocolError(expired, 'Transaction has expired.'));
        else send.onFirstCall().resolves(expired);
        const orchestrator = new ValidatorMessageOrchestrator(manager, state, config, wallet);

        t.ok(await orchestrator.send(message));
        t.ok(send.calledTwice);
        t.not(send.firstCall.args[1], send.secondCall.args[1]);
        t.alike(send.firstCall.args[0].broadcast_transaction_request.data,
            send.secondCall.args[0].broadcast_transaction_request.data, 'same signed bytes');
        t.ok(manager.incrementSentCount.calledOnceWithExactly(send.secondCall.args[1]));
        t.ok(manager.remove.notCalled);
    });
}

test('ValidatorMessageOrchestrator bounds expiry retries by eligible validators and maxRetries', async t => {
    const wallet = await createWallet(config);
    const message = createTransferMessage(config, wallet);
    const state = createState({ txValidity: b4a.from(message.tro.txv, 'hex'), isValidatorAddress: async () => true });
    for (const maxRetries of [0, 3]) {
        const manager = createValidatorConnectionManager({
            connectedPeers: [testKeyPair1.publicKey, VALIDATOR_KEY, testKeyPair3.publicKey],
            sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TX_EXPIRED),
        });
        const orchestrator = new ValidatorMessageOrchestrator(manager, state, overrideConfig({ maxRetries }), wallet);
        await t.exception(() => orchestrator.send(message), TransactionExpiryMismatchError);
        const peers = manager.sendSingleMessage.getCalls().map(call => call.args[1]);
        t.is(peers.length, maxRetries === 0 ? 1 : 2);
        t.is(new Set(peers).size, peers.length);
        t.absent(peers.includes(testKeyPair1.publicKey), 'never fall back to the requester');
        t.ok(manager.remove.notCalled);
    }
});

test('ValidatorMessageOrchestrator stops at the HTLC claim deadline even with a current TXV', async t => {
    const wallet = await createWallet(config);
    const address = addressToBuffer(wallet.address, config.addressPrefix);
    const lockId = b4a.alloc(32, 1);
    const preimage = b4a.alloc(32, 2);
    const escrow = escrowEntryUtils.init({
        lockId, lockerAddress: address, claimRecipientAddress: address, refundRecipientAddress: address,
        amount: bigIntToBuffer(100n), additionalFeeAmount: bigIntToBuffer(0n),
        hashLock: tracCryptoApi.hash.sha256(preimage), refundEpoch: uint64ToBuffer(20n),
    }, config.addressPrefix);
    const entries = new Map([[EntryType.HTLC_ESCROW + lockId.toString('hex'), escrow]]);
    const state = createState({
        txEntries: entries, signedEntries: entries, isValidatorAddress: async () => true,
        getCurrentEpoch: async () => 19n, getCurrentEpochUnsigned: async () => 20n,
    });
    const claim = await applyStateMessageFactory(wallet, config)
        .buildPartialHtlcClaimOperationMessage(wallet.address, DEFAULT_TX_VALIDITY, lockId, preimage);
    const manager = createValidatorConnectionManager({
        connectedPeers: [VALIDATOR_KEY, testKeyPair3.publicKey],
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TX_EXPIRED),
    });
    const orchestrator = new ValidatorMessageOrchestrator(manager, state, config, wallet);
    await expectSharedValidatorError(t, () => orchestrator.send(normalizeDecodedPayloadForJson(claim, config)),
        NetworkResultCode.RESULT_CODE_TX_EXPIRED, 'HTLC claim window has expired.');
    t.ok(manager.sendSingleMessage.calledOnce);
    t.ok(manager.remove.notCalled);
});

test('ValidatorMessageOrchestrator.send treats TX_ALREADY_EXISTS as success when tx is already visible locally', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TX_ALREADY_EXISTS),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    sinon.stub(orchestrator, 'waitForUnsignedState').resolves(true);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 0);
});

test('ValidatorMessageOrchestrator.send treats OPERATION_ALREADY_COMPLETED as success when tx is already visible locally', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OPERATION_ALREADY_COMPLETED),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    sinon.stub(orchestrator, 'waitForUnsignedState').resolves(true);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 0);
});

test('ValidatorMessageOrchestrator.send V1 matrix: unknown code -> UNDEFINED', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(99999),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, false);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send removes validator when threshold reached on success', async t => {
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OK),
        sentCount: config.messageThreshold,
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send retries on PeerConnectionManagerError without removing validator', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub();
    sendSingleMessage.onFirstCall().rejects(new PeerConnectionManagerError('disconnected'));
    sendSingleMessage.onSecondCall().resolves(NetworkResultCode.RESULT_CODE_OK);

    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage, sentCount: 0 });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(validatorConnectionManager.remove.callCount, 0);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
});

test('ValidatorMessageOrchestrator.send retries on generic catch error with remove + retry', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub();
    sendSingleMessage.onFirstCall().rejects(new Error('response validation failed'));
    sendSingleMessage.onSecondCall().resolves(NetworkResultCode.RESULT_CODE_OK);

    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage, sentCount: 0 });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(validatorConnectionManager.remove.callCount, 1);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
});

test('ValidatorMessageOrchestrator.send max retries guard returns false immediately', async t => {
    const config = overrideConfig({ maxRetries: 1 });
    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OK),
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message, 2);

    t.is(result, false);
    t.is(validatorConnectionManager.connectedPeers.callCount, 0);
    t.is(validatorConnectionManager.sendSingleMessage.callCount, 0);
});

test('ValidatorMessageOrchestrator.send timeout split: pending timeout rejection goes through catch and retries', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub();
    sendSingleMessage.onFirstCall().rejects(
        new ValidatorPendingRequestServiceTimeoutError('req-1', publicKeyToAddress(VALIDATOR_KEY, config), config.pendingRequestTimeout)
    );
    sendSingleMessage.onSecondCall().resolves(NetworkResultCode.RESULT_CODE_OK);

    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send timeout split: TIMEOUT result code stays in then path and does not retry', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TIMEOUT);
    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, false);
    t.is(sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send retries with another validator after an invalid completion signature', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub();
    sendSingleMessage.onFirstCall().rejects(new V1ProtocolError(
        NetworkResultCode.RESULT_CODE_TX_SIGNATURE_INVALID, 'Invalid validator signature'
    ));
    sendSingleMessage.onSecondCall().resolves(NetworkResultCode.RESULT_CODE_OK);

    const connectedPeers = [VALIDATOR_KEY, testKeyPair3.publicKey];
    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage, connectedPeers });
    validatorConnectionManager.remove.callsFake(key => {
        validatorConnectionManager.connectedPeers.returns(connectedPeers.filter(peer => peer !== key));
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(validatorConnectionManager.remove.callCount, 1);
    t.is(validatorConnectionManager.remove.firstCall.args[0], sendSingleMessage.firstCall.args[1]);
    t.not(sendSingleMessage.secondCall.args[1], sendSingleMessage.firstCall.args[1]);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
    t.is(validatorConnectionManager.incrementSentCount.firstCall.args[0], sendSingleMessage.secondCall.args[1]);
});

test('ValidatorMessageOrchestrator.send validation split: non-OK result code stays in then and uses policy', async t => {
    const config = overrideConfig({ maxRetries: 2 });
    const sendSingleMessage = sinon.stub().resolves(NetworkResultCode.RESULT_CODE_SCHEMA_VALIDATION_FAILED);
    const validatorConnectionManager = createValidatorConnectionManager({ sendSingleMessage });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, false);
    t.is(sendSingleMessage.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send legacy path succeeds and increments sent count', async t => {
    const config = overrideConfig({ maxRetries: 0 });
    const sendSingleMessage = sinon.stub().resolves(true);
    const state = { isValidatorAddress: async () => true, waitForUnsigned: sinon.stub().resolves(true) };
    const validatorConnectionManager = createValidatorConnectionManager({
        preferredProtocol: 'legacy',
        sendSingleMessage,
        sentCount: 0,
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, state, config);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 1);
    t.is(state.waitForUnsigned.callCount, 1);
    t.is(validatorConnectionManager.incrementSentCount.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
});

test('ValidatorMessageOrchestrator.send legacy path false result removes validator and retries', async t => {
    const config = overrideConfig({ maxRetries: 1 });
    const sendSingleMessage = sinon.stub().resolves(true);
    const state = { isValidatorAddress: async () => true, waitForUnsigned: sinon.stub() };
    state.waitForUnsigned.onFirstCall().resolves(false);
    state.waitForUnsigned.onSecondCall().resolves(true);
    const validatorConnectionManager = createValidatorConnectionManager({
        preferredProtocol: 'legacy',
        sendSingleMessage,
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, state, config);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(state.waitForUnsigned.callCount, 2);
    t.is(validatorConnectionManager.remove.callCount, 1);
});

test('ValidatorMessageOrchestrator.send legacy path catches send error and retries', async t => {
    const config = overrideConfig({ maxRetries: 1 });
    const sendSingleMessage = sinon.stub();
    sendSingleMessage.onFirstCall().rejects(new Error('legacy send failed'));
    sendSingleMessage.onSecondCall().resolves(true);
    const state = { isValidatorAddress: async () => true, waitForUnsigned: sinon.stub().resolves(true) };

    const validatorConnectionManager = createValidatorConnectionManager({
        preferredProtocol: 'legacy',
        sendSingleMessage,
    });
    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, state, config);
    const message = createTransferMessage(config, wallet);
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 2);
    t.is(state.waitForUnsigned.callCount, 1);
    t.is(validatorConnectionManager.remove.callCount, 0);
});

test('State.waitForUnsigned returns true when state entry appears', async t => {
    const clock = sinon.useFakeTimers({ now: 1 });
    try {
        const state = {
            get: sinon.stub()
                .onFirstCall().resolves(null)
                .onSecondCall().resolves({ tx: 'found' }),
        };

        const pending = State.prototype.waitForUnsigned.call(state, 'tx-hash', 500);
        await clock.tickAsync(450);
        const result = await pending;

        t.is(result, true);
        t.ok(state.get.callCount >= 2);
    } finally {
        clock.restore();
    }
});

test('State.waitForUnsigned returns false on timeout', async t => {
    const clock = sinon.useFakeTimers({ now: 1 });
    try {
        const state = { get: sinon.stub().resolves(null) };

        const pending = State.prototype.waitForUnsigned.call(state, 'tx-hash', 400);
        await clock.tickAsync(1000);
        const result = await pending;

        t.is(result, false);
        t.ok(state.get.callCount >= 1);
    } finally {
        clock.restore();
    }
});

test('ValidatorMessageOrchestrator.send V1 avoids selecting validator with requester address when possible', async t => {
    const requesterValidatorKey = testKeyPair1.publicKey;
    const otherValidatorKey = testKeyPair2.publicKey;
    const sendSingleMessage = sinon.stub().resolves(NetworkResultCode.RESULT_CODE_OK);

    const validatorConnectionManager = createValidatorConnectionManager({
        sendSingleMessage,
        connectedPeers: [requesterValidatorKey, otherValidatorKey],
    });
    validatorConnectionManager.getConnection = sinon.stub().returns({
        protocolSessions: {
            validator: {
                preferredProtocol: 'v1',
                supportedProtocols: {
                    LEGACY: 'legacy',
                    V1: 'v1',
                }
            }
        }
    });

    const wallet = await createWallet(config);
    const orchestrator = new ValidatorMessageOrchestrator(validatorConnectionManager, { get: async () => null, isValidatorAddress: async () => true }, config, wallet);
    const requesterAddress = publicKeyToAddress(requesterValidatorKey, config);
    const message = {
        ...createTransferMessage(config, wallet),
        address: requesterAddress,
    };
    const result = await orchestrator.send(message);

    t.is(result, true);
    t.is(sendSingleMessage.callCount, 1);
    t.is(sendSingleMessage.firstCall.args[1], otherValidatorKey);
});
