import Corestore from 'corestore';
import Autobase from 'autobase';
import b4a from 'b4a';
import { WalletProvider } from 'trac-wallet';
import { createConfig, ENV } from '../../../../src/config/env.js';
import State from '../../../../src/core/state/State.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import IndexerMessages from '../../../../src/core/network/protocols/consensus/IndexerMessages.js';
import IndexerConnectionManager from '../../../../src/core/network/services/IndexerConnectionManager.js';
import IndexerPendingRequestService from '../../../../src/core/network/protocols/consensus/v1/IndexerPendingRequestService.js';
import { EpochCoordinationRound } from '../../../../src/core/consensus/services/EpochCoordinationRound.js';
import {
    createEpochAppenderSelector,
} from '../../../../src/core/consensus/epochAppenderSelection/createEpochAppenderSelector.js';
import { EpochAppenderSelectionErrorCode } from '../../../../src/core/consensus/epochAppenderSelection/EpochAppenderSelectionError.js';
import { withSignedEpochView } from '../../../../src/core/consensus/epochAppenderSelection/epochAppenderSelectionLedgerReader.js';
import { VDFServiceManager } from '../../../../src/core/consensus/services/VDFServiceManager.js';
import { applyStateMessageFactory } from '../../../../src/messages/state/applyStateMessageFactory.js';
import { encodeApplyOperation, encodeConsensusConfig } from '../../../../src/codecs/apply/applyOperationCodec.js';
import { encodeVdfConfig } from '../../../../src/codecs/consensus/v1/vdfConfigCodec.js';
import { createMessage, uint8ToBuffer, uint16ToBuffer, uint32ToBuffer, uint64ToBuffer } from '../../../../src/utils/buffer.js';
import { addressToBuffer } from '../../../../src/core/state/utils/address.js';
import { Logger } from '../../../../src/utils/logger.js';
import { sleep as delay } from '../../../../src/utils/helpers.js';

export const VDF_DIFFICULTY = 100;
export const VDF_DISCRIMINANT_BITS = 1024;

// Poll observable progress, never use a fixed delay as evidence that work completed.
export async function waitFor(description, predicate) {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await delay(20);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

/** Real State/Autobase nodes over local Noise streams; only peer discovery is replaced. */
export async function createConsensusNetwork(t, {
    indexerCount = 5, nodeCount = 5, prepareConnections = true, beforeMembership, timings = {},
} = {}) {
    const nodes = [];
    const links = [];
    const rounds = [];
    const errors = [];
    const gates = [];
    let closing = false;
    let bootstrap;

    function recordError(error) {
        if (!closing) errors.push(error);
    }

    function deferred() {
        let resolve;
        const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
        gates.push(resolve);
        return { promise, resolve };
    }

    t.teardown(async () => {
        closing = true;
        // Attempt every cleanup even if an earlier resource fails to close.
        const failures = [];
        async function close(resource) {
            try { await resource?.close(); } catch (error) { failures.push(error); }
        }
        for (const { round } of rounds) await round.cancel();
        // Keep cleanup in one callback: Brittle does not sort teardown order after a thrown error.
        for (const release of gates) release();
        for (const node of nodes) {
            await close(node.appenderSelector);
            await close(node.vdfManager);
            await close(node.pending);
        }
        await Promise.allSettled(rounds.map(({ running }) => running));
        for (const { left, right } of links) {
            left.destroy();
            right.destroy();
        }
        for (const node of nodes) {
            await close(node.manager);
            await close(node.state);
            await close(node.store);
        }
        if (failures.length) throw new AggregateError(failures, 'Consensus network cleanup failed');
        if (errors.length) throw new AggregateError(errors, 'Consensus network reported errors');
    }, { force: true });

    // Register directory cleanup after resource cleanup, including for failed tests.
    const directory = await t.tmp();

    async function waitForReplication(description, predicate, participants = nodes) {
        let acknowledger = 0;
        try {
            await waitFor(description, async () => {
                if (errors.length) throw errors[0];
                await Promise.all(participants.map(node => node.state.refresh()));
                if (await predicate()) return true;

                // Let every node process the same heads before adding another ACK.
                const heads = participants.map(node => node.state.base.heads()
                    .map(({ key, length }) => `${key.toString('hex')}:${length}`).sort().join(','));
                if (!heads.every(value => value === heads[0])) return false;

                const node = participants[acknowledger];
                acknowledger = (acknowledger + 1) % participants.length;
                // Include writers awaiting promotion; their first ACK completes Autobase membership.
                if (node.state.base.writable) await node.state.append(null);
                return false;
            });
        } catch (error) {
            const progress = nodes.map(node => ({
                node: node.id,
                signed: node.state.getSignedLength(),
                length: node.state.getUnsignedLength(),
                indexer: node.state.isIndexer(),
            }));
            throw new Error(`${error.message}; node progress: ${JSON.stringify(progress)}`, { cause: error });
        }
    }

    async function connect(a, b) {
        const left = a.store.replicate(true, { keyPair: a.wallet });
        const right = b.store.replicate(false, { keyPair: b.wallet });
        const link = { a, b, left, right, disconnected: false };
        function onError(error) {
            // Abruptly destroying this test link can report a premature stream close.
            if (link.disconnected && error.message === 'Readable stream closed before ending') return;
            recordError(error);
        }
        left.on('error', onError);
        right.on('error', onError);
        links.push(link);
        left.pipe(right).pipe(left);
        await Promise.all([left.noiseStream.opened, right.noiseStream.opened]);
        if (!left.noiseStream.remotePublicKey.equals(b.wallet.publicKey) ||
            !right.noiseStream.remotePublicKey.equals(a.wallet.publicKey)) {
            throw new Error('Noise connection authenticated an unexpected peer');
        }
    }

    function connectionFrom(node, other) {
        const link = links.find(link => !link.disconnected && (
            (link.a === node && link.b === other) || (link.b === node && link.a === other)
        ));
        if (!link) return null;
        return link.a === node ? link.left.noiseStream : link.right.noiseStream;
    }

    async function disconnect(a, b) {
        const link = links.find(link => !link.disconnected && (
            (link.a === a && link.b === b) || (link.b === a && link.a === b)
        ));
        if (!link) throw new Error('No active link to disconnect');
        const closed = [link.left.noiseStream, link.right.noiseStream].map(stream =>
            new Promise(resolve => stream.once('close', resolve))
        );
        link.disconnected = true;
        link.left.destroy();
        link.right.destroy();
        await Promise.all(closed);
    }

    async function reconnect(a, b) {
        await connect(a, b);
        a.messages.prepareConnection(connectionFrom(a, b));
        b.messages.prepareConnection(connectionFrom(b, a));
    }

    // Additional nodes start as writers awaiting promotion.
    for (let id = 0; id < nodeCount; id++) {
        const store = new Corestore(`${directory}/node-${id}`);
        const node = { id, store, promoted: id === 0 };
        nodes.push(node);
        await store.ready();
        if (id === 0) bootstrap = await Autobase.getLocalKey(store);
        node.config = createConfig(ENV.DEVELOPMENT, {
            bootstrap,
            enableTxApplyLogs: false,
            enableInteractiveMode: false,
            enableLogTimestamp: false,
        });
        // No timeout is an expected transition in these tests. Leave time for slow CI.
        for (const [name, value] of Object.entries({
            epochSignatureTimeout: 60_000, epochAppendTimeout: 60_000, indexerPendingRequestTimeout: 60_000,
            ...timings,
        })) {
            Object.defineProperty(node.config, name, { value });
        }
        node.wallet = await new WalletProvider(node.config).generate({ derivationPath: node.config.derivationPath });
        node.state = new State(store, node.wallet, node.config);
        node.state.on('error', recordError);
        for (const previous of nodes.slice(0, -1)) await connect(previous, node);
        await node.state.ready();
        node.state.base.on('error', recordError);
        if (id === 0) await node.state.append(null);
    }

    const proposer = nodes[0];
    async function appendAdmin(build) {
        const validity = await proposer.state.getCurrentTxv();
        const factory = applyStateMessageFactory(proposer.wallet, proposer.config);
        await proposer.state.append(encodeApplyOperation(await build(factory, validity)));
    }

    async function waitForIndexerChange(node, promoted, participants = nodes) {
        const expectedKeys = nodes.filter(peer => peer === node ? promoted : peer.promoted)
            .map(peer => peer.state.writingKey.toString('hex')).sort().join(',');
        const matches = indexers => indexers.map(({ key }) => key.toString('hex')).sort().join(',') === expectedKeys;
        const change = promoted ? 'promotion' : 'removal';
        await waitForReplication(`indexer ${node.id} ${change} signed on participating nodes`, async () => {
            if (participants.includes(node) && node.state.isIndexer() !== promoted) return false;
            for (const { state } of participants) {
                if (!matches(await state.getIndexersEntry())) return false;
                if ((await state.getNodeEntry(node.wallet.address))?.isIndexer !== promoted) return false;

                // During migration the live list and signed role can update before
                // the signed system checkpoint used to select the epoch appender.
                try {
                    const signed = await withSignedEpochView(state.base, ({ system }) => matches(system.indexers));
                    if (!signed) return false;
                } catch (error) {
                    if (error.code !== EpochAppenderSelectionErrorCode.SIGNED_CHECKPOINT_UNAVAILABLE) throw error;
                    return false;
                }
            }
            return true;
        }, participants);
        node.promoted = promoted;
    }

    async function addIndexer(node, participants = nodes) {
        if (node.promoted) throw new Error(`Node ${node.id} is already an indexer`);
        await appendAdmin((factory, validity) => factory.buildCompleteAddIndexerMessage(
            proposer.wallet.address, node.wallet.address, validity
        ));
        await waitForIndexerChange(node, true, participants);
    }

    async function removeIndexer(node, participants = nodes) {
        await appendAdmin((factory, validity) => factory.buildCompleteRemoveIndexerMessage(
            proposer.wallet.address, node.wallet.address, validity
        ));
        await waitForIndexerChange(node, false, participants);
    }

    await appendAdmin((factory, validity) => factory.buildCompleteAddAdminMessage(
        proposer.wallet.address, proposer.state.writingKey, validity
    ));
    await waitForReplication('admin registration', async () =>
        (await Promise.all(nodes.map(node => node.state.getAdminEntry()))).every(Boolean)
    );

    await beforeMembership?.({ nodes, proposer });

    for (const node of nodes.slice(1)) {
        await appendAdmin((factory, validity) => factory.buildCompleteBalanceInitializationMessage(
            proposer.wallet.address, node.wallet.address, $TNK(10n), validity
        ));
        await appendAdmin((factory, validity) => factory.buildCompleteAppendWhitelistMessage(
            proposer.wallet.address, node.wallet.address, validity
        ));
        await waitForReplication(`writer ${node.id} whitelisted`, async () =>
            Boolean(await node.state.getSigned(node.wallet.address))
        );
        const validity = await proposer.state.getCurrentTxv();
        const partial = await applyStateMessageFactory(node.wallet, node.config).buildPartialAddWriterMessage(
            node.wallet.address, node.state.writingKey.toString('hex'), validity.toString('hex'), 'json'
        );
        await appendAdmin(factory => factory.buildCompleteAddWriterMessage(
            partial.address, ...['tx', 'txv', 'iw', 'in', 'is'].map(key => b4a.from(partial.rao[key], 'hex'))
        ));
        await waitForReplication(`writer ${node.id} writable`, () => node.state.base.writable);
        if (node.id < indexerCount) await addIndexer(node);
    }

    const configData = encodeVdfConfig({
        difficulty: uint32ToBuffer(VDF_DIFFICULTY),
        discriminantBitSize: uint16ToBuffer(VDF_DISCRIMINANT_BITS),
    });
    const genesisConfig = encodeConsensusConfig({ sv: uint8ToBuffer(1), cd: configData });
    await appendAdmin((factory, validity) => factory.buildCompleteSetGenesisEpochMessage(
        proposer.wallet.address, validity, genesisConfig
    ));
    await waitForReplication('signed genesis on all nodes', async () =>
        (await Promise.all(nodes.map(node => node.state.getCurrentEpoch()))).every(epoch => epoch === 0n)
    );

    for (const node of nodes) {
        node.pending = new IndexerPendingRequestService(node.config);
        node.appenderSelector = createEpochAppenderSelector(
            node.state,
            node.wallet,
            node.config,
            () => node.manager,
            new Logger(node.config),
            node.pending
        );
        await node.appenderSelector.open();
        function removeClosedSession(connection) {
            node.manager.remove(connection.remotePublicKey, connection);
        }
        node.messages = new IndexerMessages(
            node.state, node.wallet, node.config, node.pending, removeClosedSession, node.appenderSelector,
        );
        const network = {
            isConnectionPending: () => false,
            async tryConnect(publicKey) {
                const other = nodes.find(peer => peer.wallet.publicKey.toString('hex') === publicKey);
                if (!other) throw new Error('Requested peer must exist in the test network');
                const connection = connectionFrom(node, other);
                if (connection) await node.manager.add(other.wallet.publicKey, connection);
            },
        };
        node.manager = new IndexerConnectionManager(
            nodes.length, node.config, new Logger(node.config), node.messages, node.state, network, node.wallet
        );
        await node.manager.ready();
        for (const other of nodes) {
            if (prepareConnections && other !== node) node.messages.prepareConnection(connectionFrom(node, other));
        }
    }
    async function openOperations(node) {
        node.vdfManager = new VDFServiceManager(node.state, node.wallet, node.config);
        node.operations = await node.vdfManager.open();
    }
    // Other nodes can become proposers explicitly when a scenario needs another round.
    await openOperations(proposer);

    async function createProofProposal(node = proposer) {
        const epoch = await node.state.requireCurrentEpoch();
        const hash = await node.state.requireEpoch(epoch);
        const { configData: { difficulty, discriminantBitSize } } = await node.state.requireSignedConsensusConfig();
        const challenge = createMessage(
            uint16ToBuffer(node.config.networkId), uint64ToBuffer(epoch + 1n), hash,
            addressToBuffer(node.wallet.address, node.config.addressPrefix),
            uint32ToBuffer(difficulty), uint16ToBuffer(discriminantBitSize)
        );
        const proof = await node.operations.calculateVDF(challenge, difficulty, discriminantBitSize);
        return node.operations.createProofProposal(epoch, hash, proof);
    }

    function startRound(node = proposer, config = node.config) {
        const round = new EpochCoordinationRound({
            state: node.state,
            wallet: node.wallet,
            config,
            manager: node.manager,
            logger: new Logger(config),
            operations: node.operations,
            intervalMs: config.epochInterval,
            appenderSelector: node.appenderSelector,
        });
        const execution = { round, completed: false };
        rounds.push(execution);
        execution.running = round.run(() => { execution.completed = true; });
        execution.running.catch(recordError);
        return execution;
    }

    return { nodes, proposer, addIndexer, removeIndexer, appendAdmin, connectionFrom, disconnect, reconnect, createProofProposal, startRound, openOperations, waitForReplication, deferred };
}
