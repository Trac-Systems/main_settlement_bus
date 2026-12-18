import b4a from 'b4a';
import { CONSENSUS_CONFIG_INDEX_SIZE, CustomEventType, EntryType, OperationType, UINT32_MAX } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { safeDecodeConsensusConfig, safeEncodeConsensusConfig } from '../../../../codecs/apply/applyOperationCodec.js';
import { createMessage, isBufferValid, NULL_BUFFER, safeReadUint32BE, safeReadUint8, safeWriteUInt32BE } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

export const handleApplySetConsensusConfig = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplySetConsensusConfig(op, _view, base, node, batch) {
        if (!this._stateValidationSchema.validateConsensusControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        const requesterAddressString = addressUtils.bufferToAddress(op.address, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
        }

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

        const adminPublicKey = tracCryptoApi.address.decodeSafe(decodedAdminEntry.address);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }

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

        const message = createMessage(
            this._config.networkId,
            op.cco.txv,
            encodedConsensusConfig,
            op.cco.in,
            OperationType.SET_CONSENSUS_CONFIG
        );

        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(message);
        if (!b4a.equals(hash, op.cco.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isMessageVerified = tracCryptoApi.signature.verify(op.cco.is, op.cco.tx, adminPublicKey);
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.cco.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const txHashHexString = op.cco.tx.toString('hex');
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._ignoreApply("Operation has already been applied.");
        }

        const currentConsensusConfigIndexBuffer = await this._getEntryApply(EntryType.CONSENSUS_CONFIG_CURRENT, batch);
        if (currentConsensusConfigIndexBuffer === null) {
            return this._ignoreApply("Initial consensus config has not been initialized yet");
        }

        if (currentConsensusConfigIndexBuffer.length !== CONSENSUS_CONFIG_INDEX_SIZE) {
            return this._failApply("Consensus config index is malformed or corrupted.");
        }

        const currentConsensusConfigIndex = safeReadUint32BE(currentConsensusConfigIndexBuffer);
        if (currentConsensusConfigIndex === null) {
            return this._failApply("Failed to read current consensus config index from buffer");
        }
        if (currentConsensusConfigIndex === UINT32_MAX) {
            return this._failApply("Consensus config index overflow.");
        }

        const currentConsensusConfigBuffer = await this._getEntryApply(
            EntryType.CONSENSUS_CONFIG_RECORD + currentConsensusConfigIndex,
            batch
        );
        const currentConsensusConfig = safeDecodeConsensusConfig(currentConsensusConfigBuffer);
        if (currentConsensusConfig === null) {
            return this._failApply("Failed to decode current consensus config.");
        }

        const currentSchemaVersion = safeReadUint8(currentConsensusConfig.sv);
        const nextSchemaVersion = safeReadUint8(op.cco.cc.sv);
        if (currentSchemaVersion === null || currentSchemaVersion === 0) {
            return this._failApply("Current consensus config schema version is invalid.");
        }

        // Same-version parameter changes are allowed; returning to an older consensus is not.
        if (nextSchemaVersion < currentSchemaVersion) {
            return this._failApply("Consensus config schema version cannot decrease.");
        }

        const nextConsensusConfigIndex = currentConsensusConfigIndex + 1;
        const nextConsensusConfigKey = EntryType.CONSENSUS_CONFIG_RECORD + nextConsensusConfigIndex;
        const nextConsensusConfigIndexBuffer = safeWriteUInt32BE(nextConsensusConfigIndex);

        if (!isBufferValid(nextConsensusConfigIndexBuffer, CONSENSUS_CONFIG_INDEX_SIZE)) {
            return this._failApply("Failed to encode next consensus config index.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            putChange(EntryType.CONSENSUS_CONFIG_CURRENT, nextConsensusConfigIndexBuffer),
            putChange(nextConsensusConfigKey, encodedConsensusConfig),
            putChange(txHashHexString, node.value),
            { type: ChangeType.QUEUE_EVENT, event: { txHash: txHashHexString, type: CustomEventType.CONSENSUS_CONFIG_CHANGED, args: [] } }
        ];
        return this._successApply(changes, `Consensus config updated addr:wk:tx - ${requesterAddressString}:${decodedAdminEntry.wk.toString('hex')}:${txHashHexString}`);
    }
};
