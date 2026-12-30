import b4a from 'b4a';
import { address } from 'trac-crypto-api';
import { ConsensusVersion, CustomEventType, EntryType } from '../../utils/constants.js';
import { decodeEpochRecord, decodeEpochProofV1 } from '../../codecs/apply/applyOperationCodec.js';
import { decodeProofProposal } from '../../codecs/consensus/v1/consensusV1OperationCodec.js';
import { bufferToAddress } from './utils/address.js';
import nodeEntryUtils from './utils/nodeEntry.js';

const { EPOCH_CREATED, GENESIS_EPOCH_CREATED, CONSENSUS_CONFIG_CHANGED, IS_INDEXER, IS_NON_INDEXER, UNWRITABLE } = CustomEventType;

// Fast-forwarded views can be sparse. Retry on the next update if a block is unavailable.
const READ_OPTIONS = Object.freeze({ update: false, timeout: 2000 });

async function readEpoch(snapshot, epoch, from, prefix) {
    const hash = await snapshot.get(EntryType.EPOCH + epoch.toString(), READ_OPTIONS);
    if (!hash || hash.seq < from) return null;
    const proof = await snapshot.get(EntryType.EPOCH_HASH + hash.value.toString('hex'), READ_OPTIONS);
    if (!proof) throw new Error(`Missing signed proof for epoch ${epoch}`);
    const record = decodeEpochRecord(proof.value);
    if (record.sv.readUInt8() !== ConsensusVersion.VDF_V1) throw new Error('Unsupported signed epoch version');
    const proposal = decodeProofProposal(decodeEpochProofV1(record.data).pd);
    const proposerAddress = bufferToAddress(proposal.proposer, prefix);
    if (!proposerAddress || proposal.epoch.readBigUInt64BE() !== epoch) throw new Error('Invalid signed epoch proposal');
    return {
        seq: hash.seq,
        type: epoch === 0n ? GENESIS_EPOCH_CREATED : EPOCH_CREATED,
        args: [{ epoch: epoch === 0n ? 0n : b4a.from(proposal.epoch), proposerAddress }],
    };
}

async function readTransactionEvents(snapshot, prefix, events, from, ready) {
    const seen = new Set();
    for (const event of events) {
        const { type, txHash } = event;
        if (!txHash || seen.has(txHash)) continue;
        seen.add(txHash);
        const tx = await snapshot.get(txHash, READ_OPTIONS);
        if (!tx || tx.seq < from) continue;

        if (type === CONSENSUS_CONFIG_CHANGED) {
            // Preserve distinct config changes committed in the same live batch.
            ready.set(txHash, { ...event, seq: tx.seq });
            continue;
        }

        const account = address.encode(prefix, event.args[0]);
        const entry = await snapshot.get(account, READ_OPTIONS);
        const node = entry && nodeEntryUtils.decode(entry.value);
        if (!node) continue;
        if (type === IS_INDEXER && !node.isIndexer) continue;
        if (type === IS_NON_INDEXER && node.isIndexer) continue;
        if (type === UNWRITABLE && node.isWriter) continue;
        ready.set(type + account, { ...event, seq: tx.seq });
    }
}

/**
 * The signed view can contain a different operation at the same length.
 * Resolve every notification against one checkout. Hyperbee sequence numbers
 * are zero-based, so the first new record is at the previous signed length.
 */
export async function readSignedEvents(view, prefix, { events, from, to, fastForward, resync }) {
    const snapshot = view.checkout(to);
    try {
        const ready = new Map();
        if (events.some(event => event.type === GENESIS_EPOCH_CREATED)) {
            const initial = await readEpoch(snapshot, 0n, from, prefix);
            if (initial) ready.set(GENESIS_EPOCH_CREATED, initial);
        }
        if (fastForward || resync || events.some(event => event.type === EPOCH_CREATED)) {
            const current = await snapshot.get(EntryType.EPOCH_CURRENT, READ_OPTIONS);
            if (current && current.seq >= from) {
                const epoch = current.value.readBigUInt64BE();
                const latest = await readEpoch(snapshot, epoch, from, prefix);
                if (latest) ready.set(latest.type, latest);
            }
        }

        await readTransactionEvents(snapshot, prefix, events, from, ready);
        if ((fastForward || resync) && !events.some(event => event.type === CONSENSUS_CONFIG_CHANGED && ready.has(event.txHash))) {
            const config = await snapshot.get(EntryType.CONSENSUS_CONFIG_CURRENT, READ_OPTIONS);
            if (config && config.seq >= from && config.value.readUInt32BE() > 0) {
                ready.set(CONSENSUS_CONFIG_CHANGED, { type: CONSENSUS_CONFIG_CHANGED, seq: config.seq });
            }
        }

        const ordered = [...ready.values()].sort((a, b) => a.seq - b.seq);
        // Fast-forward and queue overflow can both skip individual role changes.
        if (fastForward || resync) ordered.push({ type: CustomEventType.MEMBERSHIP_RESYNC });
        return ordered;
    } finally {
        await snapshot.close();
    }
}
