import test from 'brittle';
import { createConsensusNetwork, waitFor } from '../helpers/consensusNetwork.js';
import { encodeApplyOperation } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import { applyStateMessageFactory } from '../../../../src/messages/state/applyStateMessageFactory.js';

async function buildTransfer(sender, recipient, validator) {
    const validity = await validator.state.getCurrentTxv();
    const { address, tro } = await applyStateMessageFactory(sender.wallet, sender.config)
        .buildPartialTransferOperationMessage(sender.wallet.address, recipient.wallet.address, $TNK(1n), validity, 'buffer');
    const complete = await applyStateMessageFactory(validator.wallet, validator.config)
        .buildCompleteTransferOperationMessage(address, tro.tx, tro.txv, tro.in, tro.to, tro.am, tro.is);
    return { hash: tro.tx.toString('hex'), payload: encodeApplyOperation(complete) };
}

test('a writer can publish a transfer signed before an indexer promotion in the same epoch', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 2, nodeCount: 4, prepareConnections: false });
    const [admin, sender, candidate, writer] = network.nodes;
    const sequence = await writer.state.getIndexerSequenceState();
    const txv = await writer.state.getCurrentTxv();
    const transfer = await buildTransfer(sender, candidate, writer);

    await network.addIndexer(candidate);
    t.absent(sequence.equals(await writer.state.getIndexerSequenceState()), 'the indexer sequence changed');
    t.alike(await writer.state.getCurrentTxv(), txv, 'membership alone does not expire the transfer');
    await writer.state.append(transfer.payload);
    await network.waitForReplication('transfer signed after promotion', async () => {
        const entries = await Promise.all(network.nodes.map(peer => peer.state.getSigned(transfer.hash)));
        return entries.every(entry => entry?.equals(transfer.payload));
    });
    const role = await admin.state.getNodeEntry(writer.wallet.address);
    t.ok(role.isWriter && !role.isIndexer, 'the publishing writer retains its role');
});

test('two indexers keep confirming successive writer transfers through the same relay', async t => {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 4, prepareConnections: false });
    const [relay, receiver, offline, writer] = network.nodes;
    t.is(relay.state.base.view.core.manifest.quorum, 2, 'two indexers are required to sign the view');
    t.absent(writer.state.isIndexer(), 'the dependency comes from an ordinary writer');

    const feed = writer.state.base.local;
    const reader = receiver.store.get({ key: feed.key, active: false });
    const relayFeed = relay.store.get({ key: feed.key, active: false });
    try {
        await Promise.all([reader.ready(), relayFeed.ready()]);
        const prefix = await writer.state.append(null);
        await network.waitForReplication('both indexers have the writer prefix', async () =>
            await reader.has(prefix - 1) && await relayFeed.has(prefix - 1));

        for (const peer of [relay, receiver, writer]) await network.disconnect(offline, peer);
        await network.disconnect(receiver, writer);
        await waitFor('the relay is the only source for the receiver', () =>
            reader.peers.length === 1 && reader.peers[0].remotePublicKey.equals(relay.wallet.publicKey));
        const connection = network.connectionFrom(receiver, relay);
        const sourceConnections = new Set([reader.peers[0].stream]);
        reader.on('peer-add', peer => sourceConnections.add(peer.stream));

        const indexers = [relay, receiver];
        const hashes = new Set();
        let signedLengths = indexers.map(node => node.state.getSignedLength());
        for (let round = 1; round <= 2; round++) {
            const writerTransfer = await buildTransfer(receiver, offline, writer);
            const relayTransfer = await buildTransfer(writer, receiver, relay);
            const writerLength = await writer.state.append(writerTransfer.payload);
            const isWriterHead = head => head.length === writerLength && head.key.equals(feed.key);
            if (round === 1) {
                await waitFor('the relay sees the new writer head', async () => {
                    await relay.state.refresh();
                    return relay.state.base.heads().some(isWriterHead);
                });
            } else {
                await waitFor('the relay has applied the next writer transfer', () => relay.state.get(writerTransfer.hash));
            }
            const relayLength = await relay.state.append(relayTransfer.payload);
            if (round === 1) {
                const relayEntry = await relay.state.base.local.get(relayLength - 1);
                t.ok(relayEntry.node.heads.some(isWriterHead), 'the first relay transfer explicitly depends on the writer entry');
            }
            const received = await reader.get(writerLength - 1, { raw: true, timeout: 40_000 });
            t.alike(received, await feed.get(writerLength - 1, { raw: true, wait: false }), `writer entry matches in round ${round}`);
            for (const transfer of [writerTransfer, relayTransfer]) {
                hashes.add(transfer.hash);
                await waitFor(`both indexers have signed transfer ${transfer.hash}`, async () => {
                    const values = await Promise.all(indexers.map(node => node.state.getSigned(transfer.hash)));
                    return values.every(value => value && value.equals(transfer.payload));
                });
            }
            const nextLengths = indexers.map(node => node.state.getSignedLength());
            t.ok(nextLengths.every((length, i) => length > signedLengths[i]), `both indexers advance their signed view in round ${round}`);
            signedLengths = nextLengths;
        }
        t.is(hashes.size, 4, 'four distinct transfers were confirmed');
        const signedLength = Math.min(...signedLengths);
        const [relayRoot, receiverRoot] = await Promise.all(indexers.map(node => node.state.base.view.core.treeHash(signedLength)));
        t.alike(receiverRoot, relayRoot, 'the signed view containing the transfer agrees at both indexers');
        t.is(network.connectionFrom(receiver, relay), connection, 'the original connection is still present');
        t.ok(sourceConnections.size === 1 && sourceConnections.has(connection), 'the relay connection was the only source');
    } finally {
        await Promise.all([reader.close(), relayFeed.close()]);
    }
});
