import test from 'brittle';
import b4a from 'b4a';
import sinon from 'sinon';
import createTestnet from 'hyperdht/testnet.js';
import { unsafeDecodeApplyOperation } from '../../src/codecs/apply/applyOperationCodec.js';
import { ValidatorPendingRequestServiceTimeoutError } from '../../src/core/network/protocols/validators/v1/ValidatorPendingRequestService.js';
import { $TNK, BALANCE_FEE, BALANCE_TO_STAKE, toBalance } from '../../src/core/state/utils/balance.js';
import { NetworkResultCode, OperationType } from '../../src/utils/constants.js';
import { testKeyPair1, testKeyPair2, testKeyPair3 } from '../fixtures/apply.fixtures.js';
import { fundPeer, randomBytes, setupMsbAdmin, setupMsbPeer, setupWhitelist } from '../helpers/setupApplyTests.js';
import { waitFor } from './consensus/helpers/consensusNetwork.js';

test('V1 retries a confirmed ADD_WRITER after a lost response without charging twice', async t => {
    const directory = await t.tmp();
    const testnet = await createTestnet(3);
    const peers = [];
    t.teardown(async () => {
        try {
            await Promise.all(peers.map(peer => peer.msb.close()));
        } finally {
            await testnet.destroy();
        }
    }, { force: true, order: -1 });

    const admin = await setupMsbAdmin(testKeyPair1, directory, {
        channel: randomBytes(16).toString('hex'),
        dhtBootstrap: testnet.bootstrap.map(({ host, port }) => `${host}:${port}`),
        enableInteractiveMode: false,
        enableLogTimestamp: false,
        enableRoleRequester: false,
        enableTxApplyLogs: false,
        maxRetries: 1
    });
    peers.push(admin);

    async function whitelistedPeer(name, keyPair) {
        const peer = await setupMsbPeer(name, keyPair, directory, admin.options);
        peers.push(peer);
        await fundPeer(admin, peer, $TNK(10n));
        await setupWhitelist(admin, [peer.wallet.address]);
        await waitFor(`${name} whitelisted and connected to admin`, async () =>
            peer.msb.network.validatorConnectionManager.connected(admin.wallet.publicKey) &&
            (await peer.msb.state.getNodeEntry(peer.wallet.address))?.isWhitelisted
        );
        return peer;
    }

    const validator = await whitelistedPeer('validator', testKeyPair2);
    await validator.msb.requestWriterRole(true);
    await waitFor('ordinary validator writable', () => validator.msb.state.isWritable());
    const requester = await whitelistedPeer('requester', testKeyPair3);
    const { state, network } = requester.msb;
    const { address } = requester.wallet;
    const manager = network.validatorConnectionManager;
    await waitFor('validator ready to process the request', async () =>
        manager.connected(validator.wallet.publicKey) &&
        (await state.getNodeEntry(validator.wallet.address))?.isWriter &&
        (await validator.msb.state.getNodeEntry(address))?.isWhitelisted
    );
    const before = await state.getNodeEntry(address);
    const writerBefore = await state.getNodeEntry(validator.wallet.address);
    t.absent(before.isWriter, 'requester starts without the writer role');
    t.ok(writerBefore.isWriter && !writerBefore.isIndexer, 'the first validator is an ordinary writer');

    // Both sends use live V1 connections. Simulate losing the first response only after confirmation.
    const attempts = [];
    let confirmedRequest;
    const send = manager.sendSingleMessage.bind(manager);
    const sandbox = sinon.createSandbox();
    t.teardown(() => sandbox.restore(), { force: true, order: -2 });
    sandbox.stub(manager, 'connectedPeers').callsFake(() => [
        (attempts.length ? admin : validator).wallet.publicKey.toString('hex')
    ]);
    sandbox.stub(manager, 'sendSingleMessage').callsFake(async (message, key) => {
        const data = b4a.from(message.broadcast_transaction_request.data);
        if (attempts.length && (!confirmedRequest || !b4a.equals(data, confirmedRequest))) {
            throw new Error('Expected a retry of the confirmed ADD_WRITER request');
        }
        const result = await send(message, key);
        attempts.push({ data, result });
        if (attempts.length === 1 && result === NetworkResultCode.RESULT_CODE_OK) {
            const hash = unsafeDecodeApplyOperation(data).rao.tx.toString('hex');
            await waitFor('signed writer registration on every peer', async () =>
                (await Promise.all(peers.map(peer => peer.msb.state.getSigned(hash)))).every(Boolean)
            );
            confirmedRequest = data;
            throw new ValidatorPendingRequestServiceTimeoutError(message.id, validator.wallet.address, requester.config.pendingRequestTimeout);
        }
        return result;
    });

    await requester.msb.requestWriterRole(true);
    t.alike(attempts.map(attempt => attempt.result), [
        NetworkResultCode.RESULT_CODE_OK, NetworkResultCode.RESULT_CODE_TX_ALREADY_EXISTS
    ], 'the retry is recognized as an existing transaction');
    t.is(unsafeDecodeApplyOperation(confirmedRequest).type, OperationType.ADD_WRITER, 'writer registration confirmed');
    t.alike(attempts[1]?.data, confirmedRequest, 'retry preserves the original transaction bytes');
    const after = await state.getNodeEntry(address);
    t.ok(after.isWriter, 'requester became a writer');
    t.alike(after.stakedBalance, BALANCE_TO_STAKE.value, 'requester has one stake');
    t.alike(after.balance, toBalance(before.balance).sub(BALANCE_FEE).sub(BALANCE_TO_STAKE).value, 'one fee and one stake');
    const writerAfter = await state.getNodeEntry(validator.wallet.address);
    t.ok(writerAfter.isWriter, 'validator remains a writer');
    t.alike(writerAfter.stakedBalance, writerBefore.stakedBalance, 'validator stake is unchanged');
});
