import b4a from 'b4a';
import { WRITER_BYTE_LENGTH } from '../../../utils/constants.js';
import { isBufferValid } from '../../../utils/buffer.js';

// These tags are local to apply. They are never serialized into a transaction.
export const ChangeType = Object.freeze({
    PUT: 1,
    ADD_WRITER: 2,
    REMOVE_WRITER: 3,
    QUEUE_EVENT: 4
});

/**
 * @typedef {{ type: typeof ChangeType.PUT, key: string, value: Buffer }} PutChange
 * @typedef {PutChange |
 *   { type: typeof ChangeType.ADD_WRITER, key: Buffer, isIndexer: boolean } |
 *   { type: typeof ChangeType.REMOVE_WRITER, key: Buffer } |
 *   { type: typeof ChangeType.QUEUE_EVENT, event: { type: string, args: unknown[], txHash?: string } }} ApplyChange
 */

/** @returns {PutChange} */
export function putChange(key, value) {
    return { type: ChangeType.PUT, key, value };
}

/** Validate the entire plan before the first membership change or batch write. */
export function validChanges(changes) {
    if (!Array.isArray(changes) || changes.length === 0) return false;
    for (const change of changes) {
        switch (change?.type) {
            case ChangeType.PUT:
                if (typeof change.key !== 'string' || !change.key.length ||
                    !b4a.isBuffer(change.value) || !change.value.length) return false;
                break;
            case ChangeType.ADD_WRITER:
                if (!isBufferValid(change.key, WRITER_BYTE_LENGTH) || typeof change.isIndexer !== 'boolean') return false;
                break;
            case ChangeType.REMOVE_WRITER:
                if (!isBufferValid(change.key, WRITER_BYTE_LENGTH)) return false;
                break;
            case ChangeType.QUEUE_EVENT:
                if (typeof change.event?.type !== 'string' || !change.event.type.length ||
                    !Array.isArray(change.event.args)) return false;
                break;
            default:
                return false;
        }
    }
    return true;
}
