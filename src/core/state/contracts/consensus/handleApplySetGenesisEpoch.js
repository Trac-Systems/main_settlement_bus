import b4a from 'b4a';
import { CustomEventType, EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { safeEncodeConsensusConfig } from '../../../../codecs/apply/applyOperationCodec.js';
import { createMessage, isBufferValid, NULL_BUFFER, safeWriteUInt32BE } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import { createGenesisEpochProof } from '../../utils/epochProof.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

/** @param {import('../SharedApply.js').SharedApplyBase} baseState */
export const handleApplySetGenesisEpoch = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplySetGenesisEpoch(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateConsensusControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the requester address (admin)
        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // Validate requester public key
        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
        }
        // ensure that an admin invoked this operation
        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntry === null) {
            return this._failApply("Invalid admin entry.");
        }

        const decodedAdminEntry = adminEntryUtils.decode(adminEntry, this._config.addressPrefix);
        if (decodedAdminEntry === null) {
            return this._failApply("Failed to decode admin entry.");
        }

        if (!this._isAdminApply(decodedAdminEntry, node)) {
            return this._failApply("Node is not allowed to perform this operation. (ADMIN ONLY)");
        }

        // Extract admin public key
        const adminPublicKey = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }
        // Admin consistency check
        if (!b4a.equals(adminPublicKey, requesterPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        const encodedConsensusConfig = safeEncodeConsensusConfig(op.cco.cc);

        if (encodedConsensusConfig.length === 0) {
            return this._failApply("Failed to encode consensus config.");
        }

        if (!this._validateConsensusConfigApply(op.cco.cc)) {
            return this._failApply("Consensus config validation failed.");
        }

        // verify requester signature
        const message = createMessage(
            this._config.networkId,
            op.cco.txv,
            encodedConsensusConfig,
            op.cco.in,
            OperationType.SET_GENESIS_EPOCH
        );

        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(message);
        if (!b4a.equals(hash, op.cco.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        // verify signature
        const isMessageVerified = tracCryptoApi.signature.verify(op.cco.is, op.cco.tx, adminPublicKey)
        const txHashHexString = op.cco.tx.toString('hex');

        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // verify tx validity - prevent deferred execution attack
        const txvFailure = await this._validateTxvApply(op.cco.txv, batch, base);
        if (txvFailure) return txvFailure;

        // anti-replay attack
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        const currentEpoch = await this._getEntryApply(EntryType.EPOCH_CURRENT, batch);
        if (currentEpoch !== null) {
            return this._ignoreApply("Current epoch is set. Cannot set a new genesis epoch");
        }

        const epochZero = EntryType.EPOCH + "0";
        const genesisEpochHash = await this._getEntryApply(epochZero, batch);
        if (genesisEpochHash !== null) {
            return this._ignoreApply("Genesis epoch is set. Cannot set a new one");
        }

        const currentConsensusConfigIndex = await this._getEntryApply(
            EntryType.CONSENSUS_CONFIG_CURRENT,
            batch
        );

        const genesisConsensusConfigKey = EntryType.CONSENSUS_CONFIG_RECORD + 0;

        const genesisConsensusConfig = await this._getEntryApply(
            genesisConsensusConfigKey,
            batch
        );

        // Check if currently genesis config exists
        if (currentConsensusConfigIndex !== null || genesisConsensusConfig !== null) {
            return this._ignoreApply("Genesis consensus config is set. Cannot set a new genesis epoch");
        }

        const genesisEpoch = await createGenesisEpochProof(
            requesterAddressString,
            encodedConsensusConfig,
            this._config
        );

        if (!b4a.isBuffer(genesisEpoch) || genesisEpoch.length === 0) {
            return this._failApply("Could not initialize genesis epoch");
        }

        const epochProofHash = await tracCryptoApi.hash.blake3Safe(genesisEpoch);
        if (!isBufferValid(epochProofHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash genesis epoch proof.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            putChange(EntryType.EPOCH_CURRENT, b4a.alloc(EPOCH_BYTE_LENGTH)),
            putChange(epochZero, epochProofHash),
            putChange(EntryType.EPOCH_HASH + epochProofHash.toString('hex'), genesisEpoch),
            // Record 0 preserves the initial config, including the genesis format version.
            putChange(EntryType.CONSENSUS_CONFIG_CURRENT, safeWriteUInt32BE(0)),
            // Keep the receipt immediately after config 0. genesisLegacyTxv reads
            // this pair to recover the last pre-genesis TXV throughout epoch 0.
            putChange(genesisConsensusConfigKey, encodedConsensusConfig),
            putChange(txHashHexString, node.value),
            {
                type: ChangeType.QUEUE_EVENT,
                event: { type: CustomEventType.GENESIS_EPOCH_CREATED, args: [{ epoch: 0n, proposerAddress: requesterAddressString }] }
            }
        ];
        return this._successApply(changes, `Genesis Epoch initialized addr:wk:tx - ${requesterAddressString}:${decodedAdminEntry.wk.toString('hex')}:${txHashHexString}`);
    }
};
