/**
 * Populate the checkpoint after the transitional indexers agree on its signed prefixes.
 * @type {import('../HardforkRegistry.js').Hardfork}
 */
export default {
    id: 1,
    previousFork: null,
    name: 'epoch-consensus',
    checkpoint: null,
    async checkView(view) {
        // The pre-genesis release does not define EntryType.EPOCH_CURRENT.
        if (await view.get('/epoch/current')) {
            throw new Error('Genesis already initialized.');
        }
    }
};
