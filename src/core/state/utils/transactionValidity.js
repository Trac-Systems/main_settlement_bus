import b4a from 'b4a';
import { EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH } from '../../../utils/constants.js';
import { isBufferValid, toUIntString } from '../../../utils/buffer.js';

/**
 * Reads the current transaction validity reference and, during apply, the previous
 * epoch's reference. Read both the pointer and the hashes from the same view.
 * The first active epoch has no eligible predecessor.
 *
 * @param {object} view Signed Hyperbee checkout or the current apply batch.
 * @param {Buffer} activationEpoch First epoch using epoch hashes, encoded as a big-endian uint64.
 * @param {function(): Promise<Buffer|null>} getLegacyTxv Indexer sequence hash for the pre-fork rules.
 * @param {object} [options] Validity window.
 * @param {boolean} [options.allowPrevious=false] Include the previous epoch during apply.
 * @returns {Promise<Array<Buffer|null>>} Current reference first. A failed legacy lookup can return null.
 * @throws {Error} If the activation setting or a required epoch record is invalid.
 */
export async function readTxvs(view, activationEpoch, getLegacyTxv, { allowPrevious = false } = {}) {
    if (!isBufferValid(activationEpoch, EPOCH_BYTE_LENGTH)) {
        throw new Error('Invalid TXV activation epoch');
    }

    const entry = await view.get(EntryType.EPOCH_CURRENT);
    if (entry === null) return [await getLegacyTxv()];
    if (!isBufferValid(entry.value, EPOCH_BYTE_LENGTH)) {
        throw new Error('Invalid current epoch');
    }

    const epoch = entry.value;
    const comparison = b4a.compare(epoch, activationEpoch);
    if (comparison < 0) return [await getLegacyTxv()];

    const hashes = [await readEpochHash(view, epoch)];
    if (allowPrevious && comparison > 0) {
        hashes.push(await readEpochHash(view, previousEpoch(epoch)));
    }
    return hashes;
}

// The caller only decrements an epoch strictly above the activation threshold.
function previousEpoch(epoch) {
    const previous = b4a.from(epoch);
    let i = previous.length - 1;
    while (previous[i] === 0) {
        previous[i--] = 0xff;
    }
    previous[i]--;
    return previous;
}

async function readEpochHash(view, epochBuffer) {
    const epoch = toUIntString(epochBuffer);
    const hash = (await view.get(EntryType.EPOCH + epoch))?.value;
    if (!isBufferValid(hash, HASH_BYTE_LENGTH)) {
        throw new Error(`Invalid or missing epoch hash for ${epoch}`);
    }
    return hash;
}
