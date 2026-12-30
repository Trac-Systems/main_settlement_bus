import b4a from 'b4a';
import { HASH_BYTE_LENGTH } from '../../../utils/constants.js';
import { isBufferValid } from '../../../utils/buffer.js';

/**
 * @typedef {object} TxvSnapshot Hyperbee checkout or snapshot used by StateApi.
 * @property {number} version
 * @property {(key: string) => Promise<{seq: number, value: Buffer}|null>} get
 * @property {(seq: number) => Promise<{key: string, value: Buffer}|null>} getBySeq
 *
 * @typedef {{ current: Buffer, previous: Buffer|null }} TxvWindow
 */

export class InvalidTxvStateError extends Error {}

/**
 * Check a transaction against the window returned by StateApi.
 *
 * @param {TxvWindow} window
 * @param {Buffer} txv
 * @returns {boolean}
 */
export function matchesTxv({ current, previous }, txv) {
    if (!isBufferValid(txv, HASH_BYTE_LENGTH)) return false;
    if (b4a.equals(txv, current)) return true;

    return previous !== null && b4a.equals(txv, previous);
}
