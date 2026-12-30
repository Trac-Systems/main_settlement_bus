import b4a from 'b4a';
import { CONSENSUS_CONFIG_INDEX_SIZE, ConsensusVersion, CustomEventType, EntryType, EPOCH_BYTE_LENGTH, HASH_BYTE_LENGTH } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { VDF_INTERRUPTED } from '../../../consensus/services/VDFVerifier.js';
import { safeDecodeConsensusConfig, safeDecodeEpochProofV1, safeEncodeEpochProofV1, safeEncodeEpochRecord } from '../../../../codecs/apply/applyOperationCodec.js';
import { createMessage, incrementBuffer, isBufferValid, NULL_BUFFER, safeReadUint32BE, safeReadUint8, safeToUIntString, uint16ToBuffer } from '../../../../utils/buffer.js';
import { safeDecodeProofProposal, safeDecodeProofProposalApproval } from '../../../../codecs/consensus/v1/consensusV1OperationCodec.js';
import addressUtils from '../../utils/address.js';
import { safeDecodeVdfConfig } from '../../../../codecs/consensus/v1/vdfConfigCodec.js';
import { ChangeType, putChange } from '../ApplyChanges.js';

/** @param {import('../SharedApply.js').SharedApplyBase} baseState */
export const handleApplySetEpochOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplySetEpochOperation(op, _view, base, _node, batch) {
        if (!this._stateValidationSchema.validateSetEpochOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        const currentConsensusConfigIndexBuffer = await this._getEntryApply(EntryType.CONSENSUS_CONFIG_CURRENT, batch);
        if (currentConsensusConfigIndexBuffer === null) {
            return this._failApply("Consensus config is not initialized.");
        }

        if (currentConsensusConfigIndexBuffer.length !== CONSENSUS_CONFIG_INDEX_SIZE) {
            return this._failApply("Consensus config data is malformed or corrupted.");
        }

        const currentConsensusConfigIndex = safeReadUint32BE(currentConsensusConfigIndexBuffer);
        const consensusConfigBuffer = await this._getEntryApply(
            EntryType.CONSENSUS_CONFIG_RECORD + currentConsensusConfigIndex,
            batch
        );
        if (consensusConfigBuffer === null) {
            return this._failApply("Consensus config record does not exist.");
        }

        const consensusConfig = safeDecodeConsensusConfig(consensusConfigBuffer);
        if (consensusConfig === null) {
            return this._failApply("Failed to decode consensus config.");
        }

        const consensusSchemaVersion = safeReadUint8(consensusConfig.sv);
        const epochSchemaVersion = safeReadUint8(op.seo.sv);
        if (consensusSchemaVersion !== epochSchemaVersion) {
            return this._failApply("Epoch schema version does not match the current consensus config.");
        }

        // Use the config at this point in replay, including earlier updates in this batch.
        switch (consensusSchemaVersion) {
            case ConsensusVersion.VDF_V1:
                return this._applyVdfV1Epoch(op, consensusConfig, base, batch);
            default:
                return this._failApply("Unsupported epoch schema version.");
        }
    }

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _applyVdfV1Epoch(op, consensusConfig, base, batch) {
        const epochProof = safeDecodeEpochProofV1(op.seo.data);
        if (epochProof === null) {
            return this._failApply("Failed to decode epoch data.");
        }
        if (!this._stateValidationSchema.validateEpochProofV1(epochProof)) {
            return this._failApply("Epoch data schema validation failed.");
        }

        const { pd: encodedProofProposal, app: encodedApprovals } = epochProof;

        const requesterAddressBuffer = op.address;
        const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, this._config.addressPrefix);
        if (requesterAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // validate requester public key
        const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
        if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode requester public key.");
        }

        const proofProposal = safeDecodeProofProposal(encodedProofProposal);
        if (proofProposal === null) {
            return this._failApply("Failed to decode proof proposal.");
        }

        const currentEpochBuffer = await this._getEntryApply(EntryType.EPOCH_CURRENT, batch);
        if (currentEpochBuffer === null) {
            return this._failApply("Current epoch is not initialized. Genesis epoch has not been set.");
        }

        const nextEpochBuffer = incrementBuffer(currentEpochBuffer, EPOCH_BYTE_LENGTH);
        if (nextEpochBuffer === null) {
            return this._failApply("Current epoch index value is invalid or corrupted");
        }

        const proposedEpochBuffer = proofProposal.epoch;
        const epochIndexCompare = b4a.compare(nextEpochBuffer, proposedEpochBuffer);

        // String helpers
        const currentEpochStr = safeToUIntString(currentEpochBuffer);
        const nextEpochStr = safeToUIntString(nextEpochBuffer);
        if (nextEpochStr === null || currentEpochStr === null) {
            return this._failApply("Epoch index data is malformed or corrupted.");
        }

        if (epochIndexCompare > 0) { // proposedEpoch < nextEpoch
            return this._ignoreApply(`Stale epoch proposal. Epoch ${currentEpochStr} is already committed.`);
        }

        if (epochIndexCompare < 0) { // proposedEpoch > nextEpoch
            return this._failApply(`Unexpected epoch. Proposal must target epoch ${nextEpochStr} but got ${safeToUIntString(proposedEpochBuffer)}.`);
        }

        const expectedNetworkId = uint16ToBuffer(this._config.networkId);
        if (!b4a.equals(proofProposal.network_id, expectedNetworkId)) {
            return this._failApply("Invalid proof proposal network id.");
        }

        const currentEpochHash = await this._getEntryApply(EntryType.EPOCH + currentEpochStr, batch);
        if (currentEpochHash === null || !b4a.equals(currentEpochHash, proofProposal.previous_epoch_record_hash)) {
            return this._failApply(`Previous epoch record hash mismatch for epoch ${currentEpochStr}.`);
        }

        const decodedVdfParams = safeDecodeVdfConfig(consensusConfig.cd);
        if (decodedVdfParams === null) {
            return this._failApply("Invalid VDF params value.");
        }

        const { difficulty, discriminantBitSize } = decodedVdfParams;
        if (
            !b4a.equals(difficulty, proofProposal.difficulty) ||
            !b4a.equals(discriminantBitSize, proofProposal.discriminant_bit_size)
        ) {
            return this._failApply("VDF parameters do not match the current consensus config.");
        }

        const indexers = Object.values(base.system.indexers);
        const indexerAddresses = new Set();
        for (const indexer of indexers) {
            const indexerAddressBuffer = await this._getRegisteredWriterKeyApply(batch, indexer.key.toString('hex'));
            if (!indexerAddressBuffer) continue;
            const indexerAddress = addressUtils.bufferToAddress(indexerAddressBuffer, this._config.addressPrefix);
            if (indexerAddress) indexerAddresses.add(indexerAddress);
        }

        const proposerAddress = addressUtils.bufferToAddress(proofProposal.proposer, this._config.addressPrefix);
        if (!proposerAddress || !indexerAddresses.has(proposerAddress)) {
            return this._failApply("Proposer is not a registered indexer.");
        }

        const indexerCount = indexers.length;
        const quorumThreshold = indexerCount <= 2 ? 1 : Math.floor(indexerCount / 2) + 1;
        const approvalCount = 1 + encodedApprovals.length; // proposer plus submitted approvals (proposer's own verified signature counts as one approval)

        if (approvalCount < quorumThreshold) {
            return this._failApply(`Insufficient submitted approvals for quorum. Required ${quorumThreshold}, got ${approvalCount}.`);
        }

        const challengeData = createMessage(
            proofProposal.network_id,
            proofProposal.epoch,
            proofProposal.previous_epoch_record_hash,
            proofProposal.proposer,
            proofProposal.difficulty,
            proofProposal.discriminant_bit_size
        );

        const proposerPublicKey = tracCryptoApi.address.decodeSafe(proposerAddress);
        let proposalSignatureVerified = false;
        if (!b4a.equals(proposerPublicKey, NULL_BUFFER)) {
            const proposalMessage = createMessage(challengeData, proofProposal.proof);
            const proposalHash = await tracCryptoApi.hash.blake3Safe(proposalMessage);
            proposalSignatureVerified = tracCryptoApi.signature.verify(proofProposal.signature, proposalHash, proposerPublicKey);
        }
        if (!proposalSignatureVerified) {
            return this._failApply("Failed to verify proof proposal signature.");
        }

        const approvalErrorMessage = await this._validateEpochApprovals(
            encodedApprovals,
            indexerAddresses,
            proposerAddress,
            challengeData,
            proofProposal
        );
        if (approvalErrorMessage) {
            return this._failApply(approvalErrorMessage);
        }

        let vdfProofVerified;
        try {
            vdfProofVerified = await this._vdfVerifier.verify(
                challengeData,
                difficulty.readUInt32BE(0),
                proofProposal.proof,
                discriminantBitSize.readUInt16BE(0)
            );
        } catch (error) {
            if (!this.closing) console.error('SET_EPOCH verification unavailable', error);
        }
        if (vdfProofVerified === false) {
            return this._failApply("VDF proof is invalid.");
        }
        // A verifier exception leaves the result undefined. With false handled above,
        // any result other than true means we have no verdict. Interrupt before
        // flushing the batch or penalizing the writer for a local failure.
        if (vdfProofVerified !== true) return base.interrupt(VDF_INTERRUPTED);

        const encodedEpochProof = safeEncodeEpochProofV1(epochProof);
        if (encodedEpochProof.length === 0) {
            return this._failApply("Failed to encode epoch proof.");
        }

        const encodedEpochRecord = safeEncodeEpochRecord({ sv: op.seo.sv, data: encodedEpochProof });
        if (encodedEpochRecord.length === 0) {
            return this._failApply("Failed to encode epoch record.");
        }

        const epochProofHash = await tracCryptoApi.hash.blake3Safe(encodedEpochRecord);
        if (!isBufferValid(epochProofHash, HASH_BYTE_LENGTH)) {
            return this._failApply("Failed to hash epoch proof.");
        }

        /** @type {import('../ApplyChanges.js').ApplyChange[]} */
        const changes = [
            putChange(EntryType.EPOCH_CURRENT, nextEpochBuffer),
            putChange(EntryType.EPOCH + nextEpochStr, epochProofHash),
            putChange(EntryType.EPOCH_HASH + epochProofHash.toString('hex'), encodedEpochRecord),
            {
                type: ChangeType.QUEUE_EVENT,
                event: { type: CustomEventType.EPOCH_CREATED, args: [{ epoch: b4a.from(nextEpochBuffer), proposerAddress }] }
            }
        ];
        return this._successApply(changes, `Epoch ${nextEpochStr} committed. proposer:approvals - ${proposerAddress}:${approvalCount}`);
    }

    async _validateEpochApprovals(encodedApprovals, indexerAddresses, proposerAddress, challengeData, proofProposal) {
        const approverIdentities = new Set();

        for (const encodedApproval of encodedApprovals) {
            const approval = safeDecodeProofProposalApproval(encodedApproval);
            if (approval === null) return 'Failed to decode epoch approval.';

            const approverAddress = addressUtils.bufferToAddress(approval.approver, this._config.addressPrefix);
            if (!approverAddress) return 'Epoch approval contains an invalid approver.';
            if (approverAddress === proposerAddress) return 'Proposer cannot approve its own epoch proposal.';
            if (!indexerAddresses.has(approverAddress)) return 'Epoch approver is not a registered indexer.';
            if (approverIdentities.has(approverAddress)) return 'Epoch approval contains a duplicate approver.';

            const approverPublicKey = tracCryptoApi.address.decodeSafe(approverAddress);
            if (b4a.equals(approverPublicKey, NULL_BUFFER)) return 'Failed to decode epoch approver public key.';

            const approvalMessage = createMessage(
                challengeData,
                proofProposal.proof,
                approval.approver,
                proofProposal.signature
            );
            let approvalVerified = false;
            const approvalHash = await tracCryptoApi.hash.blake3Safe(approvalMessage);
            approvalVerified = tracCryptoApi.signature.verify(
                approval.approval_sig,
                approvalHash,
                approverPublicKey
            );

            if (!approvalVerified) return 'Failed to verify epoch approval signature.';

            approverIdentities.add(approverAddress);
        }

        return null;
    }
};
