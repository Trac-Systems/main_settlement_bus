import b4a from 'b4a';
import compactEncoding from 'compact-encoding';
import Hypercore from 'hypercore';
import { MerkleTreeBatch } from 'hypercore/lib/merkle-tree.js';
import { wire } from 'hypercore/lib/messages.js';
import Verifier from 'hypercore/lib/verifier.js';
import { CONSENSUS_CONFIG_INDEX_SIZE, EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH } from '../../../utils/constants.js';
import { isHexString, isTransactionRecordPut, sleep } from '../../../utils/helpers.js';
import tracCryptoApi from 'trac-crypto-api';
import { isBufferValid, safeWriteUInt32BE } from '../../../utils/buffer.js';
import addressUtils from '../utils/address.js';
import adminEntryUtils from '../utils/adminEntry.js';
import nodeEntryUtils from '../utils/nodeEntry.js';
import lengthEntryUtils from '../utils/lengthEntry.js';
import transactionUtils from '../utils/transaction.js';
import { readTxvs } from '../utils/transactionValidity.js';
import remote from 'hypercore/lib/fully-remote-proof.js';
import { decodeVersionedConsensusConfig } from '../../../utils/consensusConfig.js';
import { readEpochAppenderSelectionContext, readEpochAppendOutcome } from '../../consensus/epochAppenderSelection/epochAppenderSelectionLedgerReader.js';
import _ from 'lodash';

/**
 * @import { AdminEntry } from '../utils/adminEntry.js'
 * @import { NodeEntry } from '../utils/nodeEntry.js'
 * @import { ConsensusConfig } from '../../../utils/consensusConfig.js'
 * @import { EpochAppenderSelectionContext, EpochAppendPublication, EpochAppendOutcomeResult } from '../../consensus/epochAppenderSelection/epochAppenderSelectionState.js'
 */

/**
 * @typedef {object} PublicationReceipt
 * @property {string} txHash Transaction hash supplied by the caller.
 * @property {Buffer} completeTx Encoded transaction supplied to Autobase.
 * @property {Buffer|null} proof Encoded Hypercore proof, or `null` if unavailable.
 * @property {string|null} proofError Reason the proof is unavailable, or `null` on success.
 * @property {Date} timestamp Local time recorded after appending the batch.
 * @property {number} blockNumber Zero-based block index in the local writer log.
 */

/**
 * @typedef {object} VerifiedPublicationProof
 * @property {{index: number, value: Buffer}} block Proven writer block and its raw bytes.
 * @property {{signers: Array<{publicKey: Buffer}>}} manifest Hypercore manifest identifying the writer.
 * @property {{start: number, length: number, signature: Buffer}} upgrade Signed tree upgrade covering the block.
 */

/**
 * Adds the state API to a base class. Signed reads use the confirmed prefix of the
 * application view. Unsigned reads include changes that may still be reordered.
 *
 * @template {function(new: *, ...*)} T
 * @param {T} baseState Base class for the state mixins.
 * @returns A subclass with state queries and queued writes.
 */
export const stateApi = baseState => class extends baseState {

    /**
     * @returns {boolean} Whether the local Autobase writer can append operations.
     */
    isWritable() {
        return this._base.writable;
    }

    /**
     * @returns {boolean} Whether Autobase currently treats the local writer as an indexer.
     */
    isIndexer() {
        return this._base.isIndexer;
    }

    /**
     * @returns {Promise<number>} Number of indexers in the current Autobase system view.
     */
    async indexerCount() {
        return (await this.getIndexersEntry()).length;
    }

    /**
     * @returns {number} Total application view length, including pending changes.
     */
    getUnsignedLength() {
        return this._base.view.core.length;
    }

    /**
     * @returns {number} Length of the signed prefix of the application view.
     */
    getSignedLength() {
        return this._base.view.core.signedLength;
    }

    /**
     * Reads the current epoch ID from signed state.
     *
     * @returns {Promise<bigint|null>} Epoch ID, or `null` before genesis.
     * @throws {RangeError} If the stored value is too short to read a 64-bit ID.
     */
    async getCurrentEpoch() {
        const currentEpoch = await this.getSigned(EntryType.EPOCH_CURRENT);
        return _.isNil(currentEpoch) ? null : currentEpoch.readBigUInt64BE(0);
    }

    /**
     * Reads the current epoch ID including pending epoch changes.
     *
     * @returns {Promise<bigint|null>} Epoch ID, or `null` for a missing or malformed entry.
     */
    async getCurrentEpochUnsigned() {
        const currentEpoch = await this.get(EntryType.EPOCH_CURRENT);
        return isBufferValid(currentEpoch, EPOCH_BYTE_LENGTH) ? currentEpoch.readBigUInt64BE(0) : null;
    }

    /**
     * Requires an initialized epoch in signed state.
     *
     * @returns {Promise<bigint>} Current epoch ID, including `0n` for genesis.
     * @throws {Error} When genesis epoch state has not been initialized.
     */
    async requireCurrentEpoch() {
        const currentEpoch = await this.getCurrentEpoch();
        if (_.isNil(currentEpoch)) {
            throw new Error(
                'Current epoch is not initialized. Genesis epoch has not been set.'
            );
        }
        return currentEpoch;
    }

    /**
     * Reads the signed epoch hash stored under `/epoch/<epoch>`.
     *
     * @param {bigint|number|string} count Epoch ID. Use a bigint or string above the safe integer range.
     * @returns {Promise<Buffer|null>} Epoch hash, or `null` when the epoch is not stored.
     * @throws {Error} If the ID is missing or cannot be converted to a bigint.
     */
    async getEpoch(count) {
        if (_.isNil(count)) {
            throw new Error(
                'Cannot read epoch: epoch id is required.'
            );
        }

        const epochId = typeof count === 'bigint' ? count : BigInt(count);
        return await this.getSigned(EntryType.EPOCH + epochId.toString());
    }

    /**
     * Requires the signed epoch hash stored under `/epoch/<epoch>`.
     *
     * @param {bigint|number|string} count Epoch ID.
     * @returns {Promise<Buffer>} Epoch hash.
     * @throws {Error} If the ID is missing or invalid, or the epoch is absent.
     */
    async requireEpoch(count) {
        const epochHash = await this.getEpoch(count);
        if (_.isNil(epochHash)) {
            const epochId = typeof count === 'bigint' ? count : BigInt(count);
            throw new Error(
                `Cannot read epoch ${epochId}: epoch is not initialized or does not exist.`
            );
        }
        return epochHash;
    }

    /**
     * Reads the signed record stored under `/epochHash/<epochHash>`.
     * Decode the `{ sv, data }` envelope with `decodeEpochRecord`, then use
     * the stored schema version `sv` to decode historical data.
     *
     * @param {Buffer|string} epochHash Epoch hash as a buffer or hex string.
     * @returns {Promise<Buffer|null>} Encoded epoch record, or `null` when it is not stored.
     * @throws {Error} When epoch hash is missing.
     */
    async getEpochProof(epochHash) {
        if (_.isNil(epochHash)) {
            throw new Error('Cannot read epoch proof: epoch hash is required.');
        }

        const epochHashString = b4a.isBuffer(epochHash) ? epochHash.toString('hex') : epochHash.toString();
        return await this.getSigned(EntryType.EPOCH_HASH + epochHashString);
    }

    /**
     * Requires the signed `{ sv, data }` epoch record under `/epochHash/<epochHash>`.
     *
     * @param {Buffer|string} epochHash Epoch hash as a buffer or hex string.
     * @returns {Promise<Buffer>} Encoded epoch record.
     * @throws {Error} When epoch hash is missing or the epoch proof is not stored.
     */
    async requireEpochProof(epochHash) {
        const epochProof = await this.getEpochProof(epochHash);
        if (_.isNil(epochProof)) {
            const epochHashString = b4a.isBuffer(epochHash) ? epochHash.toString('hex') : epochHash.toString();
            throw new Error(
                `Cannot read epoch proof ${epochHashString}: epoch proof is not initialized or does not exist.`
            );
        }
        return epochProof;
    }

    /**
     * @returns {Buffer} Shared 16-byte transaction fee in atomic units. Treat it as read-only.
     */
    getFee() {
        return transactionUtils.FEE;
    }

    /**
     * Reads a raw value from the live application view, including pending changes.
     *
     * @param {string|Buffer} key Entry key.
     * @returns {Promise<Buffer|null>} Stored bytes, or `null` if the key is absent.
     */
    async get(key) {
        const result = await this._base.view.get(key);
        if (result === null) return null;
        return result.value;
    }

    /**
     * Polls the live view for a transaction. Each read follows a delay, so the
     * last read may finish after the timeout. A match can still be unsigned.
     *
     * @param {string} txHash Hex transaction hash.
     * @param {number} timeout Time in milliseconds during which a new poll may start.
     * @param {number} [interval=200] Delay in milliseconds before each read.
     * @returns {Promise<boolean>} Whether a poll found the transaction.
     */
    async waitForUnsigned(txHash, timeout, interval = 200) {
        const start = Date.now();
        while (Date.now() - start < timeout) {
            await sleep(interval);
            const entry = await this.get(txHash);
            if (entry) return true;
        }

        return false;
    }

    /**
     * Reads a value from the view checked out at the current signed length.
     * Consensus channel admission uses `{ wait: false, update: false }` to avoid
     * waiting for replication while deciding whether to open the channel.
     *
     * @param {string|Buffer} key Entry key.
     * @param {object} [options={}] Read options forwarded to Hyperbee.
     * @param {boolean} [options.wait=true] Wait for missing blocks to be replicated.
     *   When false, a missing block causes an error.
     * @param {boolean} [options.update=true] Allow Hyperbee to update an empty view before reading.
     * @returns {Promise<Buffer|null>} Stored bytes, or `null` if the key is absent.
     * @throws {Error} If the signed checkout cannot read a required block.
     */
    async getSigned(key, options = {}) {
        const view_session = this._base.view.checkout(this._base.view.core.signedLength);
        try {
            const result = await view_session.get(key, options);
            return result ? result.value : null;
        } finally {
            await view_session.close();
        }
    }

    /**
     * Reads the admin wallet address and writing key from signed state.
     *
     * @returns {Promise<AdminEntry|null>} Decoded admin, or `null` for a missing or malformed record.
     */
    async getAdminEntry() {
        const adminEntry = await this.getSigned(EntryType.ADMIN);
        return adminEntry ? adminEntryUtils.decode(adminEntry, this._config.addressPrefix) : null;
    }

    /**
     * Reads the node's signed roles, balances and license.
     *
     * @param {string} address Bech32m wallet address.
     * @returns {Promise<NodeEntry|null>} Decoded node, or `null` for a missing or invalid record.
     */
    async getNodeEntry(address) {
        const nodeEntry = await this.getSigned(address);
        return nodeEntry ? nodeEntryUtils.decode(nodeEntry) : null;
    }

    /**
     * Reads the node's roles, balances and license including pending changes.
     *
     * @param {string} address Bech32m wallet address.
     * @returns {Promise<NodeEntry|null>} Decoded node, or `null` for a missing or invalid record.
     */
    async getNodeEntryUnsigned(address) {
        const nodeEntry = await this.get(address);
        return nodeEntry ? nodeEntryUtils.decode(nodeEntry) : null;
    }

    /**
     * Checks local validator eligibility against Autobase and the live node entry.
     * The admin indexer has a separate check in `isAdminAllowedToValidate`.
     *
     * @param {string} address Local wallet address.
     * @returns {Promise<boolean>} True when the local node can write and both sources
     *   identify it as a non-indexer writer.
     */
    async allowedToValidate(address) {
        const localWritable = this.isWritable(); // signed
        const localIndexer = this.isIndexer(); // signed

        const unsignedNodeEntry = await this.getNodeEntryUnsigned(address);
        if (!unsignedNodeEntry) return false;

        const unsignedIsWriter = unsignedNodeEntry.isWriter;
        const unsignedIsIndexer = unsignedNodeEntry.isIndexer;

        return !!(localWritable && !localIndexer) && (unsignedIsWriter && !unsignedIsIndexer)
    }

    /**
     * @returns {Promise<boolean>} Whether both the local wallet address and writing key
     *   match the signed admin record.
     */
    async isAdmin() {
        const adminEntry = await this.getAdminEntry();
        return !!adminEntry && this._wallet?.address === adminEntry?.address && b4a.equals(adminEntry?.wk, this.writingKey)
    }

    /**
     * Compares only the wallet address with the signed admin record.
     *
     * @param {string} targetAddress Wallet address to check.
     * @returns {Promise<boolean>} Whether the address belongs to the admin.
     */
    async isAdminAddress(targetAddress) {
        const adminEntry = await this.getAdminEntry();
        return (adminEntry?.address === targetAddress);
    }

    /**
     * Checks whether the local admin can validate while the network has few writers.
     *
     * @returns {Promise<boolean>} True for a writable admin indexer while the count of
     *   other active writers is below `maxWritersForAdminIndexerConnection`.
     */
    async isAdminAllowedToValidate() {
        if (!this.isWritable() || !this.isIndexer() || !await this.isAdmin()) return false;
        const activeWriters = await this.getActiveWriterCount(true);
        return activeWriters < this._config.maxWritersForAdminIndexerConnection;
    }

    /**
     * Checks remote validator eligibility. An ordinary writer must hold that role
     * in both the signed and live views. An indexer must match the signed admin
     * address and writing key and satisfy the active writer limit.
     *
     * @param {string} address Remote wallet address.
     * @returns {Promise<boolean>} Whether the peer currently qualifies as a validator.
     */
    async isValidatorAddress(address) {
        const entry = await this.getNodeEntryUnsigned(address);
        if (!entry?.isWriter) return false;
        if (!entry.isIndexer) {
            const signedEntry = await this.getNodeEntry(address);
            return !!signedEntry?.isWriter && !signedEntry.isIndexer;
        }

        const admin = await this.getAdminEntry();
        if (address !== admin?.address || !entry.wk || !admin.wk || !b4a.equals(entry.wk, admin.wk)) return false;
        return await this.getActiveWriterCount(true) < this._config.maxWritersForAdminIndexerConnection;
    }

    /**
     * Checks the whitelist flag in the signed node entry.
     *
     * @param {string} address Wallet address to check.
     * @returns {Promise<boolean>} True only for a valid entry with the whitelist flag set.
     */
    async isAddressWhitelisted(address) {
        const nodeEntry = await this.getNodeEntry(address);
        if (nodeEntry === null) return false;
        return !!nodeEntry.isWhitelisted;
    }

    /**
     * Reads indexers in the order maintained by the current Autobase system view.
     *
     * @returns {Promise<Array<{key: Buffer, length: number}>>} Writing keys and writer lengths.
     */
    async getIndexersEntry() {
        return Object.values(this._base.system.indexers);
    }

    /**
     * Resolves the current indexer keys through the signed writer address registry.
     *
     * @param {string} targetAddress Bech32m wallet address to check.
     * @param {object} [options] Hyperbee options forwarded to each `getSigned` call.
     * @returns {Promise<boolean>} Whether a registered indexer matches the address.
     */
    async isIndexerAddress(targetAddress, options) {
        const targetAddressBuffer = addressUtils.addressToBuffer(targetAddress, this._config.addressPrefix);
        if (targetAddressBuffer.length === 0) return false;
        const entries = await this.getIndexersEntry();
        for (const entry of entries) {
            const address = await this.getSigned(EntryType.WRITER_ADDRESS + b4a.toString(entry.key, 'hex'), options);
            if (address && b4a.equals(targetAddressBuffer, address)) return true;
        }
        return false;
    }

    /**
     * Counts distinct registered wallet addresses among active writers. Skips
     * removed writers, invalid addresses and all indexers except the admin.
     * Each counting mode caches its result until the system core length changes.
     *
     * @param {boolean} [excludeAdmin=false] Also skip the signed admin address.
     * @returns {Promise<number>} Active writer count used for validator capacity checks.
     */
    async getActiveWriterCount(excludeAdmin = false) {
        const cached = this._activeWriterCountCache.get(excludeAdmin);
        const systemLength = this._base.system?.core?.length ?? -1;

        if (cached && cached.systemLength === systemLength) {
            return cached.value;
        }

        const activeAddresses = new Set();
        const adminAddress = (await this.getAdminEntry())?.address ?? null;

        // sometimes autobase swaps _applyState while performing a bump which will generate the system to be "empty" (it is just a proxy getter to applyState with a null check).
        // since this thing is responsible for permissions, it was opted out to perform a realignment check prior instead of safe navigating to respond the query (especially given that there is a cache in place).
        await this.refresh()

        for await (const { key, value } of this._base.system.list()) {
            if (!key || !value || value.isRemoved) continue;

            const writerKeyHex = key.toString('hex');
            const addressBuffer = await this.getRegisteredWriterKey(writerKeyHex);
            if (!addressBuffer) continue;

            const address = addressUtils.bufferToAddress(addressBuffer, this._config.addressPrefix);
            if (!address) continue;

            // Non-admin indexers do not participate in validator capacity decisions.
            if (value.isIndexer && address !== adminAddress) continue;
            if (excludeAdmin && address === adminAddress) continue;

            activeAddresses.add(address);
        }

        const count = activeAddresses.size;
        this._activeWriterCountCache.set(excludeAdmin, { systemLength, value: count });
        return count;
    }

    /**
     * Asks Autobase to process available updates to the local views.
     *
     * @returns {Promise<void>} Resolves when the update finishes.
     */
    async refresh() {
        return await this._base.update()
    }

    /**
     * Emits queued apply events whose required view length has been signed.
     * Later events stay queued for the next update.
     *
     * @param {number} [signedLength] Signed application view length. Defaults to `getSignedLength()`.
     * @returns {void}
     */
    handleViewUpdate(signedLength = this.getSignedLength()) {
        this._stateEventQueue.flush(signedLength, (event, ...args) => {
            this._emitEvent(event, ...args);
        });
    }

    /**
     * Checks a writing key against the current Autobase indexer list.
     *
     * @param {Buffer|null} wk Binary writing key.
     * @returns {Promise<boolean>} Whether the key is present. A null key returns false.
     */
    async isWkInIndexersEntry(wk) {
        if (wk === null) return false;
        return Object.values(this._base.system.indexers)
            .some(entry => b4a.equals(entry.key, wk));
    }

    /**
     * Reads the signed writer index length. Use `getActiveWriterCount` for current membership.
     *
     * @returns {Promise<number|null>} Number of indexed entries, or `null` before initialization.
     */
    async getWriterLength() {
        const writersLength = await this.getSigned(EntryType.WRITERS_LENGTH);
        return writersLength ? lengthEntryUtils.decodeBE(writersLength) : null;
    }

    /**
     * @returns {Promise<number|null>} Signed license count, or `null` before initialization.
     */
    async getLicenseCount() {
        const licenseLength = await this.getSigned(EntryType.LICENSE_COUNT);
        return licenseLength ? lengthEntryUtils.decodeBE(licenseLength) : null;
    }

    /**
     * Looks up a wallet address in the signed license index.
     *
     * @param {number} licenseId Numeric license ID.
     * @returns {Promise<string|null>} Bech32m address, or `null` if missing or invalid.
     */
    async getAddressByLicenseId(licenseId) {
        const address = await this.getSigned(EntryType.LICENSE_INDEX + licenseId);
        return address ? addressUtils.bufferToAddress(address, this._config.addressPrefix) : null;
    }

    /**
     * Reads a wallet address from the signed writer index.
     *
     * @param {number} index Zero-based writer index.
     * @returns {Promise<Buffer|null>} Address bytes, or `null` if the entry is absent
     *   or the index is outside the range from zero to `Number.MAX_SAFE_INTEGER`.
     */
    async getWriterIndex(index) {
        if (index < 0 || index > Number.MAX_SAFE_INTEGER) return null;
        const writerPublicKey = await this.getSigned(EntryType.WRITERS_INDEX + index);
        return writerPublicKey ? writerPublicKey : null;
    }

    /**
     * Looks up a deployment in the signed registry.
     *
     * @param {string} bootstrap Bootstrap key as 64 hex characters.
     * @returns {Promise<Buffer|null>} Encoded deployment, or `null` for an invalid or unknown key.
     */
    async getRegisteredBootstrapEntry(bootstrap) {
        if (!bootstrap || !isHexString(bootstrap) || bootstrap.length !== 64) return null;
        return await this.getSigned(EntryType.DEPLOYMENT + bootstrap);
    }

    /**
     * Looks up a deployment in the live registry, including pending registrations.
     *
     * @param {string} bootstrap Bootstrap key as 64 hex characters.
     * @returns {Promise<Buffer|null>} Encoded deployment, or `null` for an invalid or unknown key.
     */
    async getRegisteredBootstrapEntryUnsigned(bootstrap) {
        if (!bootstrap || !isHexString(bootstrap) || bootstrap.length !== 64) return null;
        return await this.get(EntryType.DEPLOYMENT + bootstrap);
    }

    /**
     * Queues a local Autobase append. Check signed state separately for confirmation.
     *
     * @param {Buffer|Buffer[]|null} payload Encoded operation, batch, or `null` to acknowledge the current heads.
     * @returns {Promise<number>} Local writer length returned by Autobase.
     * @throws {Error} If Autobase cannot append to the local writer.
     */
    async append(payload) {
        return this._writeQueue.add(() => this._base.append(payload));
    }

    /**
     * Appends a batch and builds one proof per block from the same writer snapshot.
     * A missing block or failed proof sets `proofError` on that receipt and leaves
     * the remaining receipts available. Publication alone does not confirm execution.
     *
     * @param {Buffer[]} batch Encoded transactions in append order.
     * @param {string[]} batchTxHashes One hex transaction hash per batch item, in the same order.
     * @returns {Promise<PublicationReceipt[]>} Receipts in batch order.
     * @throws {Error} If the append fails or the snapshot cannot be opened, read or closed.
     */
    async appendWithProofOfPublication(batch, batchTxHashes) {
        return this._writeQueue.add(async () => {

            const core = this._base.local;
            const end = await this._base.append(batch);
            const start = end - batch.length;
            const timestamp = new Date();
            const snapshot = core.snapshot(); // consistent view while generating proofs.
            await snapshot.ready();
            // TODO: check state if specific tx has been appened THEN generate a proof.
            try {
                const receipts = [];
                let failedProofs = 0;
                for (let i = 0; i < batch.length; i++) {
                    const blockNumber = start + i;
                    const completeTx = batch[i];
                    const txHash = batchTxHashes[i];

                    let proof = null;
                    let proofError = null;

                    // wait:false makes get fail fast (null) instead of waiting for missing data/replication.
                    const rawBlock = await snapshot.get(blockNumber, { raw: true, wait: false });
                    if (!rawBlock) {
                        proofError = `Missing raw block after append (block=${blockNumber}, start=${start}, end=${end})`;
                        failedProofs++;
                    } else {
                        try {
                            proof = await remote.proof(snapshot, { index: blockNumber, block: rawBlock });
                        } catch (error) {
                            proofError = `Proof generation failed (block=${blockNumber}, start=${start}, end=${end}): ${error?.message ?? 'unknown error'}`;
                            failedProofs++;
                        }
                    }
                    receipts.push({
                        txHash,
                        completeTx,
                        proof,
                        proofError,
                        timestamp,
                        blockNumber
                    });
                }
                if (failedProofs > 0) {
                    console.error(`appendWithProof completed with ${failedProofs} proof failures (batch=${batch.length})`);
                }
                return receipts;
            } finally {
                await snapshot.close();
            }
        });
    }

    /**
     * Verifies that the block belongs to a Hypercore head signed by the writer
     * beyond any inherited prologue. Callers must still match the writer and
     * block contents to the expected transaction.
     *
     * @param {Buffer} buffer Encoded publication proof prefixed with the discovery key.
     * @returns {Promise<{proof: VerifiedPublicationProof}>} Decoded and verified Hypercore proof.
     * @throws {Error} If the proof cannot be decoded or verified.
     */
    async verifyProofOfPublication(buffer) {
        // The signed writer registry can arrive before the writer's Hypercore manifest.
        const state = { buffer, start: 0, end: buffer.byteLength };
        const discoveryKey = compactEncoding.fixed32.decode(state);
        const proof = wire.data.decode(state);
        const { manifest, block, upgrade } = proof;
        if (manifest?.signers.length !== 1 || manifest.allowPatch ||
            !block?.value || !upgrade?.signature || upgrade.start !== 0) {
            throw new Error('Proof of publication verification failed');
        }

        const verifier = Verifier.fromManifest(manifest);
        const batch = new MerkleTreeBatch({
            roots: [], fork: 0, length: 0, byteLength: 0, prologue: verifier.prologue,
        });
        // The upgrade must include the proven block and end at a head signed by the writer.
        if (!b4a.equals(discoveryKey, Hypercore.discoveryKey(verifier.manifestHash)) ||
            !batch.verifyUpgrade(proof) || batch.length <= (verifier.prologue?.length ?? 0) ||
            !verifier.verify(batch, batch.signature)) {
            throw new Error('Proof of publication verification failed');
        }
        return { proof };
    }

    /**
     * Gets the reference accepted for signing and broadcasting a new transaction.
     * Uses the indexer sequence until the signed view reaches the activation epoch.
     *
     * @returns {Promise<Buffer>} Current 32-byte TXV.
     * @throws {Error} If the signed epoch or its hash cannot be read.
     */
    async getCurrentTxv() {
        const view = this._base.view.checkout(this.getSignedLength());
        try {
            const [current] = await readTxvs(view, this._txvActivationEpoch, () => this.getIndexerSequenceState());
            return current;
        } finally {
            await view.close();
        }
    }

    /**
     * Hashes the concatenated indexer keys in system order. Writer lengths are excluded.
     *
     * @returns {Promise<Buffer>} BLAKE3 digest of the current indexer sequence.
     */
    async getIndexerSequenceState() {
        const buf = []
        for (const indexer of Object.values(this._base.system.indexers)) {
            buf.push(indexer.key);
        }
        return await tracCryptoApi.hash.blake3(b4a.concat(buf));
    }

    /**
     * Checks the signed balance initialization flag.
     *
     * @returns {Promise<boolean>} True only when the stored flag encodes zero.
     */
    async isInitalizationDisabled() {
        // Retrieve the flag to verify if initialization is allowed
        let initialization = await this.getSigned(EntryType.INITIALIZATION);

        if (initialization === null) {
            return false
        } else {
            return b4a.equals(initialization, safeWriteUInt32BE(0))
        }
    }

    /**
     * Looks up a transaction by its raw hash key in the signed application view.
     *
     * @param {string} hash Transaction hash as 64 hex characters.
     * @returns {Promise<number|null>} Hyperbee sequence number of the signed entry,
     *   or `null` if the transaction is absent from signed state.
     * @throws {Error} If the hash does not contain exactly 64 hex characters.
     */
    async getTransactionConfirmedLength(hash) {
        if (!isHexString(hash) || hash.length !== 64) {
            throw new Error("Invalid hash format");
        }

        const snapshot = this._base.view.checkout(this.getSignedLength());
        try {
            const entry = await snapshot.get(hash);
            return entry ? entry.seq : null;
        } finally {
            await snapshot.close();
        }
    }

    /**
     * Scans signed history for transaction and epoch record writes in sequence order.
     * The end is capped at the current signed length. Equal bounds return an empty array.
     *
     * @param {number} startSignedLength Inclusive starting sequence number.
     * @param {number} endSignedLength Exclusive ending sequence number.
     * @returns {Promise<Array<{hash: string, confirmed_length: number}>>} Hex hashes and their
     *   Hyperbee sequence numbers, with the key prefix removed from epoch hashes.
     * @throws {Error} If the bounds are negative, non-integer or reversed, or a nonempty
     *   range starts at or beyond the current signed length.
     */
    async confirmedTransactionsBetween(startSignedLength, endSignedLength) {
        if (!Number.isInteger(startSignedLength) || !Number.isInteger(endSignedLength)) {
            throw new Error("Params must be integer");
        }

        if (startSignedLength < 0 || endSignedLength < 0) {
            throw new Error("Params must be non-negative");
        }

        if (startSignedLength > endSignedLength) {
            throw new Error("endSignedLength must be greater than or equal to startSignedLength");
        }

        if (startSignedLength === endSignedLength) return [];

        const currentSignedLength = this.getSignedLength();
        const signedLength2End = Math.min(currentSignedLength, endSignedLength);

        const startSeq = startSignedLength;
        const endSeq = signedLength2End - 1;

        if (startSeq > endSeq) {
            throw new Error("Invalid range");
        }

        const historyStream = this._base.view.createHistoryStream({
            gte: startSeq,
            lte: endSeq
        });

        let hashes = [];
        for await (const entry of historyStream) {
            if (isTransactionRecordPut(entry)) {
                hashes.push({ hash: entry.key, confirmed_length: entry.seq });
            } else if (entry.type === 'put' && entry.key.startsWith(EntryType.EPOCH_HASH)) {
                // Epoch records share this history, but have their own key namespace.
                const hash = entry.key.slice(EntryType.EPOCH_HASH.length);
                if (hash.length === HASH_BYTE_LENGTH * 2 && isHexString(hash)) {
                    hashes.push({ hash, confirmed_length: entry.seq });
                }
            }
        }

        return hashes;
    }

    /**
     * Resolves a writing key to its registered wallet address in the live view.
     *
     * @param {string} writingKey Hex-encoded writing key.
     * @returns {Promise<Buffer|null>} Address bytes, an empty buffer for an invalid
     *   address, or `null` if the key has no registration.
     */
    async getRegisteredWriterKey(writingKey) {
        const entry = await this.get(EntryType.WRITER_ADDRESS + writingKey);
        return entry ? addressUtils.addressToBuffer(entry, this._config.addressPrefix) : null;
    }

    /**
     * Decodes the consensus record selected by the signed config pointer.
     *
     * @returns {Promise<ConsensusConfig|null>} Signed config, or `null` if the pointer is absent.
     * @throws {Error} If the pointer is malformed or the selected record is missing,
     *   invalid or encoded with an unsupported schema version.
     */
    async getSignedConsensusConfig() {
        const currentConfigPointer = await this.getSigned(EntryType.CONSENSUS_CONFIG_CURRENT);
        if (_.isNil(currentConfigPointer)) return null;

        if (!b4a.isBuffer(currentConfigPointer) || currentConfigPointer.length !== 4) {
            throw new Error('Invalid current consensus config pointer.');
        }

        const currentConfigIndex = currentConfigPointer.readUInt32BE(0);

        const encodedConsensusConfig = await this.getSigned(EntryType.CONSENSUS_CONFIG_RECORD + currentConfigIndex);
        if (_.isNil(encodedConsensusConfig)) {
            throw new Error(`Consensus config record ${currentConfigIndex} does not exist.`);
        }

        return decodeVersionedConsensusConfig(encodedConsensusConfig);
    }

    /**
     * Requires an initialized consensus config in signed state.
     *
     * @returns {Promise<ConsensusConfig>} Decoded signed config.
     * @throws {Error} If the config is uninitialized or cannot be read or decoded.
     */
    async requireSignedConsensusConfig() {
        const consensusConfig = await this.getSignedConsensusConfig();
        if (_.isNil(consensusConfig)) {
            throw new Error('Consensus config is not initialized.');
        }
        return consensusConfig;
    }

    /**
     * Reads the parent epoch, indexer membership and consensus config hash from
     * one signed checkpoint for the next appender election.
     *
     * @returns {Promise<EpochAppenderSelectionContext>} Election context for the next epoch.
     * @throws {Error} If the checkpoint or required election data is missing or invalid.
     */
    getEpochAppenderSelectionContext() {
        return readEpochAppenderSelectionContext(this._base, this._config);
    }

    /**
     * Checks signed epoch progress and the local writer log for a saved publication.
     * Another indexer may have advanced the epoch. An unknown outcome leaves the
     * local append unresolved.
     *
     * @param {EpochAppendPublication|null} publication Saved append details, or `null` if unavailable.
     * @returns {Promise<EpochAppendOutcomeResult>} Epoch advanced, append rejected, or outcome unknown.
     * @throws {Error} If a required block or signed checkpoint cannot be read.
     */
    getEpochAppendOutcome(publication) {
        return readEpochAppendOutcome(this._base, publication);
    }

    /**
     * Authorizes the epoch inside the write queue immediately before appending.
     * The callback receives the hex writer key and the next zero-based block index.
     * It must throw or reject to prevent the write.
     *
     * @param {Buffer} payload Encoded epoch operation reserved by the selected appender.
     * @param {function({writerKey: string, from: number}): Promise<void>} authorizeEpochAppend
     *   Checks the reservation and saves the writer position.
     * @returns {Promise<number>} Local writer length after the append.
     * @throws {Error} If authorization or the append fails.
     */
    appendEpoch(payload, authorizeEpochAppend) {
        return this._writeQueue.add(async () => {
            await authorizeEpochAppend({
                writerKey: this._base.local.key.toString('hex'),
                from: this._base.local.length,
            });
            return this._base.append(payload);
        });
    }

    /**
     * Reads the config pointer and its record from one live snapshot so that
     * concurrent updates cannot mix versions.
     *
     * @returns {Promise<ConsensusConfig|null>} Config including pending changes, or `null` if the pointer is absent.
     * @throws {Error} If the pointer is malformed or the selected record is missing,
     *   invalid or encoded with an unsupported schema version.
     */
    async getUnsignedConsensusConfig() {
        // Keep the pointer and record in the same view while unsigned state can change.
        const snapshot = this._base.view.snapshot();
        try {
            const currentConfigPointer = (await snapshot.get(EntryType.CONSENSUS_CONFIG_CURRENT))?.value;
            if (_.isNil(currentConfigPointer)) return null;

            if (!b4a.isBuffer(currentConfigPointer) || currentConfigPointer.length !== CONSENSUS_CONFIG_INDEX_SIZE) {
                throw new Error('Invalid current consensus config pointer.');
            }

            const currentConfigIndex = currentConfigPointer.readUInt32BE(0);
            const encodedConsensusConfig = (await snapshot.get(EntryType.CONSENSUS_CONFIG_RECORD + currentConfigIndex))?.value;
            if (_.isNil(encodedConsensusConfig)) {
                throw new Error(`Consensus config record ${currentConfigIndex} does not exist.`);
            }

            return decodeVersionedConsensusConfig(encodedConsensusConfig);
        } finally {
            await snapshot.close();
        }
    }
};
