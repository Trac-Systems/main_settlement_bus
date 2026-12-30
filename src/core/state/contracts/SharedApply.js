import b4a from 'b4a';
import {
    CONSENSUS_CONFIG_SCHEMA_VERSION_BYTE_LENGTH, ConsensusVersion, EntryType, EPOCH_BYTE_LENGTH,
    HASH_BYTE_LENGTH, LICENSE_BYTE_LENGTH, OperationType, UINT32_MAX, VDF_PROOF_BYTE_LENGTHS
} from '../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { deepCopyBuffer, isBufferValid, isZeroBuffer, NULL_BUFFER, safeReadUint8, safeWriteUInt32BE } from '../../../utils/buffer.js';
import { safeDecodeApplyOperation } from '../../../codecs/apply/applyOperationCodec.js';
import { safeDecodeVdfConfig } from '../../../codecs/consensus/v1/vdfConfigCodec.js';
import addressUtils from '../utils/address.js';
import adminEntryUtils from '../utils/adminEntry.js';
import nodeEntryUtils, { NODE_ENTRY_SIZE } from '../utils/nodeEntry.js';
import nodeRoleUtils from '../utils/roles.js';
import lengthEntryUtils from '../utils/lengthEntry.js';
import { BALANCE_FEE, BALANCE_TO_STAKE, BALANCE_ZERO, toBalance, toTerm } from '../utils/balance.js';
import { Status } from '../utils/transaction.js';
import { ChangeType, putChange } from './ApplyChanges.js';

/** @typedef {ReturnType<typeof sharedApply>} SharedApplyBase */

/**
 * @typedef {object} TxvBatch
 * @property {number} version
 * @property {(key: string) => Promise<{seq: number, value: Buffer}|null>} get
 * @property {(seq: number) => Promise<{key: string, value: Buffer}|null>} getBySeq
 * @typedef {{system: {indexers: Array<{key: Buffer}>}}} TxvBase
 */

/**
 * @typedef {object} PreparedOperation
 * @property {number} status
 * @property {import('./ApplyChanges.js').ApplyChange[]} changes Ordered effects of one operation.
 * @property {string} [reason]
 * @property {string} [log] Optional transaction log for a successfully staged operation.
 */

export const sharedApply = baseState => class extends baseState {

    /** @returns {PreparedOperation} */
    _failApply(reason) {
        return { status: Status.FAILURE, changes: [], reason };
    }

    /** @returns {PreparedOperation} */
    _ignoreApply(reason) {
        return { status: Status.IGNORE, changes: [], reason };
    }

    /**
     * @param {PreparedOperation['changes']} changes
     * @param {string} [log]
     * @returns {PreparedOperation}
     */
    _successApply(changes, log) {
        /** @type {PreparedOperation} */
        const result = { status: Status.SUCCESS, changes };
        if (log && this._config.enableTxApplyLogs) result.log = log;
        return result;
    }

    _validateConsensusConfigApply(consensusConfig) {
        if (!isBufferValid(consensusConfig?.sv, CONSENSUS_CONFIG_SCHEMA_VERSION_BYTE_LENGTH)) {
            return false;
        }

        switch (safeReadUint8(consensusConfig.sv)) {
            case ConsensusVersion.VDF_V1: {
                const configData = safeDecodeVdfConfig(consensusConfig.cd);
                if (configData === null) return false;

                return !isZeroBuffer(configData.difficulty) &&
                    Object.hasOwn(VDF_PROOF_BYTE_LENGTHS, configData.discriminantBitSize.readUInt16BE(0));
            }
            default:
                return false;
        }
    }

    _isAdminApply(adminEntry, node) {
        if (!adminEntry || !node) return false;
        return b4a.equals(adminEntry.wk, node.from.key);
    }

    async _getEntryApply(key, batch) {
        const entry = await batch.get(key);
        return deepCopyBuffer(entry?.value)
    }

    async _getDeploymentEntryApply(key, batch) {
        const entry = await batch.get(EntryType.DEPLOYMENT + key);
        return deepCopyBuffer(entry?.value)
    }

    /**
     * @param {Buffer} txv
     * @param {TxvBatch} batch
     * @param {TxvBase} base
     * @returns {Promise<PreparedOperation|null>} Failure or null when the TXV is accepted.
     */
    async _validateTxvApply(txv, batch, base) {
        const window = await this._getTxvWindowApply(batch, base);
        if (window === null) return this._failApply("Invalid transaction validity state.");

        if (isBufferValid(txv, HASH_BYTE_LENGTH)) {
            if (b4a.equals(txv, window.current)) return null;
            if (window.previous !== null && b4a.equals(txv, window.previous)) return null;
        }
        return this._failApply("Transaction was not executed.");
    }

    /**
     * Read the batch on each operation so earlier writes in the same batch take effect.
     * Invalid entries return null. Failed storage reads propagate to Autobase.
     *
     * @param {TxvBatch} batch
     * @param {TxvBase} base
     * @returns {Promise<{current: Buffer, previous: Buffer|null}|null>}
     */
    async _getTxvWindowApply(batch, base) {
        const currentEpoch = await batch.get(EntryType.EPOCH_CURRENT);
        if (!currentEpoch) {
            const current = await this._getIndexerSequenceStateApply(base);
            if (current === null) return null;
            return { current, previous: null };
        }

        if (!isBufferValid(currentEpoch.value, EPOCH_BYTE_LENGTH)) return null;
        const epoch = b4a.from(currentEpoch.value).readBigUInt64BE(0);
        const current = await this._getEpochProofHashApply(epoch, batch);
        if (current === null) return null;

        const previous = epoch === 0n
            ? await this._getPreGenesisTxvApply(batch)
            : await this._getEpochProofHashApply(epoch - 1n, batch);
        if (previous === null) return null;
        return { current, previous };
    }

    /** @param {TxvBase} base */
    async _getIndexerSequenceStateApply(base) {
        try {
            const indexers = base.system.indexers;
            if (!indexers) return null;

            const writingKeys = Object.values(indexers).map(indexer => indexer.key);
            const hash = await tracCryptoApi.hash.blake3Safe(b4a.concat(writingKeys));
            return isBufferValid(hash, HASH_BYTE_LENGTH) ? hash : null;
        } catch (error) {
            console.error(error);
            return null;
        }
    }

    /**
     * @param {bigint} epoch
     * @param {TxvBatch} batch
     */
    async _getEpochProofHashApply(epoch, batch) {
        const entry = await batch.get(EntryType.EPOCH + epoch.toString());
        if (!entry || !isBufferValid(entry.value, HASH_BYTE_LENGTH)) return null;
        return entry.value;
    }

    /**
     * Epoch zero accepts the TXV from the genesis receipt, even after membership changes.
     * SET_GENESIS_EPOCH writes its receipt immediately after config 0.
     *
     * @param {TxvBatch} batch
     */
    async _getPreGenesisTxvApply(batch) {
        const genesisConfig = await batch.get(EntryType.CONSENSUS_CONFIG_RECORD + '0');
        if (!genesisConfig || !Number.isSafeInteger(genesisConfig.seq) || genesisConfig.seq + 1 >= batch.version) {
            return null;
        }

        const receipt = await batch.getBySeq(genesisConfig.seq + 1);
        if (!receipt) return null;
        const operation = safeDecodeApplyOperation(receipt.value);
        if (
            operation?.type !== OperationType.SET_GENESIS_EPOCH ||
            !isBufferValid(operation.cco?.txv, HASH_BYTE_LENGTH) ||
            !isBufferValid(operation.cco.tx, HASH_BYTE_LENGTH) ||
            receipt.key !== operation.cco.tx.toString('hex')
        ) {
            return null;
        }
        return operation.cco.txv;
    }

    async _isWriterKeyInIndexerListApply(wk, base) {
        try {
            return Object.values(base.system.indexers).some(entry => b4a.equals(entry.key, wk));
        } catch (error) {
            console.error(error);
            return null
        }
    }

    async _isValidatorValidApply(validatorEntryBuffer, node, op) {
        // TODO: Maybe we should transfer all validator checks to this function (address, pubKey, signature, etc)
        if (validatorEntryBuffer === null) {
            this._safeLogApply(op.type, "Incoming validator entry is null.", node.from.key)
            return false;
        };

        const decodedValidatorEntry = nodeEntryUtils.decode(validatorEntryBuffer);
        if (decodedValidatorEntry === null) {
            this._safeLogApply(op.type, "Failed to decode validator entry.", node.from.key)
            return false;
        };

        // validator must be active writer
        if (!decodedValidatorEntry.isWriter) {
            this._safeLogApply(op.type, "Operation validator is not active", node.from.key)
            return false;
        };

        // The autobase payload should be appended by the node that signed the partial operation.
        const validatorWk = decodedValidatorEntry.wk;
        if (!b4a.equals(validatorWk, node.from.key)) {
            this._safeLogApply(op.type, "Validator cannot be the same as requester.", node.from.key)
            return false;
        }
        return true;
    }

    /**
     * Retrieves the address assigned to a given writing key from the registry.
     *
     * @param {Object} batch - The current Hyperbee batch instance used for reading state.
     * @param {string} writingKey - The writing key in hex string format.
     * @returns {Promise<Buffer|null>} Address assigned to the writing key, or null if unregistered.
     */
    async _getRegisteredWriterKeyApply(batch, writingKey) {
        return this._getEntryApply(EntryType.WRITER_ADDRESS + writingKey, batch);
    }

    async _isApplyInitalizationDisabled(batch) {
        // Retrieve the flag to verify if initialization is allowed
        let initialization = await this._getEntryApply(EntryType.INITIALIZATION, batch);
        if (initialization === null) {
            return false
        } else {
            return b4a.equals(initialization, safeWriteUInt32BE(0))
        }
    }

    _safeLogApply(operationType = "Common", errorMessage, writingKey = null) {
        if (!this._config.enableErrorApplyLogs) return;
        try {
            const date = new Date().toISOString();
            const wk = writingKey ? writingKey.toString('hex') : 'N/A';
            console.error(`[${date}][${operationType}][${errorMessage}][${wk}]`);
        } catch (e) {
            console.error(`[LOG_ERROR][Failed to log error][${e}]`);
        }
    }

    _stakeBalanceApply(nodeEntryBuffer, node) {
        if (!nodeEntryBuffer || nodeEntryBuffer.length === 0 || nodeEntryBuffer.length !== NODE_ENTRY_SIZE) {
            this._safeLogApply("StakeBalance", "Invalid node entry buffer", node.from.key);
            return null;
        }

        const decodedNodeEntry = nodeEntryUtils.decode(nodeEntryBuffer);
        if (decodedNodeEntry === null) {
            this._safeLogApply("StakeBalance", "Failed to decode node entry", node.from.key);
            return null;
        }

        const currentNodeBalance = toBalance(decodedNodeEntry.balance);
        if (currentNodeBalance === null) {
            this._safeLogApply("StakeBalance", "Invalid node balance", node.from.key);
            return null;
        }

        if (!currentNodeBalance.greaterThanOrEquals(BALANCE_TO_STAKE)) {
            this._safeLogApply("StakeBalance", "Insufficient balance to stake", node.from.key);
            return null;
        }

        const newNodeBalance = currentNodeBalance.sub(BALANCE_TO_STAKE);
        if (newNodeBalance === null) {
            this._safeLogApply("StakeBalance", "Failed to subtract stake balance", node.from.key);
            return null;
        }

        const updatedNodeEntryWithBalance = newNodeBalance.update(nodeEntryBuffer);
        if (updatedNodeEntryWithBalance === null) {
            this._safeLogApply("StakeBalance", "Failed to update node entry with new balance", node.from.key);
            return null;
        }

        const updatedNodeEntryWithAllBalances = nodeEntryUtils.setStakedBalance(updatedNodeEntryWithBalance, BALANCE_TO_STAKE.value);
        if (updatedNodeEntryWithAllBalances === null) {
            this._safeLogApply("StakeBalance", "Failed to set staked balance in node entry", node.from.key);
            return null;
        }

        return updatedNodeEntryWithAllBalances;
    }

    _withdrawStakedBalanceApply(nodeEntryBuffer, node) {
        if (!nodeEntryBuffer || nodeEntryBuffer.length === 0 || nodeEntryBuffer.length !== NODE_ENTRY_SIZE) {
            this._safeLogApply("withdrawStakedBalanceApply", "Invalid node entry buffer", node.from.key);
            return null;
        }

        const decodedNodeEntry = nodeEntryUtils.decode(nodeEntryBuffer);
        if (decodedNodeEntry === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Failed to decode node entry", node.from.key);
            return null;
        }

        const stakedBalance = toBalance(decodedNodeEntry.stakedBalance);
        if (stakedBalance === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Invalid staked balance", node.from.key);
            return null;
        }

        if (!stakedBalance.greaterThan(BALANCE_ZERO)) {
            this._safeLogApply("withdrawStakedBalanceApply", "No staked balance to unstake", node.from.key);
            return null;
        }

        const currentNodeBalance = toBalance(decodedNodeEntry.balance);
        if (currentNodeBalance === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Invalid current balance", node.from.key);
            return null;
        }

        const newNodeBalance = currentNodeBalance.add(stakedBalance);
        if (newNodeBalance === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Failed to add staked balance to current balance", node.from.key);
            return null;
        }

        const updatedNodeEntryWithBalance = newNodeBalance.update(nodeEntryBuffer);
        if (updatedNodeEntryWithBalance === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Failed to update node entry with new balance", node.from.key);
            return null;
        }

        const updatedNodeEntryWithAllBalances = nodeEntryUtils.setStakedBalance(updatedNodeEntryWithBalance, BALANCE_ZERO.value);
        if (updatedNodeEntryWithAllBalances === null) {
            this._safeLogApply("withdrawStakedBalanceApply", "Failed to set staked balance in node entry", node.from.key);
            return null;
        }

        return updatedNodeEntryWithAllBalances;

    }

    /** @returns {Promise<PreparedOperation>} */
    async _prepareValidatorPenalty(writingKeyBuffer, batch, invalidOperations) {
        const adminEntryBuffer = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntryBuffer === null) {
            return this._failApply("Admin entry not found");
        }
        const adminEntry = adminEntryUtils.decode(adminEntryBuffer, this._config.addressPrefix);
        if (adminEntry === null) {
            return this._failApply("Failed to decode admin entry");
        }

        if (b4a.equals(adminEntry.wk, writingKeyBuffer)) {
            return this._ignoreApply("Admin cannot be penalized");
        }

        const validatorWk = writingKeyBuffer.toString('hex');

        const validatorAddressBuffer = await this._getRegisteredWriterKeyApply(batch, validatorWk);
        if (validatorAddressBuffer === null) {
            return this._failApply(`No validator found for writing key: ${validatorWk}`);
        }

        const validatorAddressString = addressUtils.bufferToAddress(validatorAddressBuffer, this._config.addressPrefix);
        if (validatorAddressString === null) {
            return this._failApply(`Invalid validator address: ${validatorAddressString}`);
        }

        const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
        if (b4a.equals(validatorPublicKey, NULL_BUFFER)) {
            return this._failApply(`Failed to decode validator public key: ${validatorAddressString}`);
        }

        const validatorNodeEntryBuffer = await this._getEntryApply(validatorAddressString, batch);
        if (validatorNodeEntryBuffer === null) {
            return this._failApply(`No node entry found for validator address: ${validatorAddressString}`);
        }

        const decodedValidatorNodeEntry = nodeEntryUtils.decode(validatorNodeEntryBuffer);
        if (decodedValidatorNodeEntry === null) {
            return this._failApply(`Failed to decode validator node entry for address: ${validatorAddressString}`);
        }

        // The generic writer penalty must not change the consensus membership.
        if (decodedValidatorNodeEntry.isIndexer) {
            return this._ignoreApply("Indexer cannot be penalized");
        }

        const stakedBalance = toBalance(decodedValidatorNodeEntry.stakedBalance);

        if (stakedBalance === null) {
            return this._failApply(`Invalid staked balance for validator address: ${validatorAddressString}`);
        }

        const penalty = BALANCE_FEE.mul(toTerm(BigInt(invalidOperations)));

        if (penalty === null) {
            return this._failApply(`Failed to calculate penalty for validator address: ${validatorAddressString}`);
        }

        const deductedStakedBalance = penalty.greaterThanOrEquals(stakedBalance) ? BALANCE_ZERO : stakedBalance.sub(penalty);

        if (deductedStakedBalance === null) {
            return this._failApply(`Failed to subtract penalty from staked balance for validator address: ${validatorAddressString}`);
        }

        // Return any stake left after the penalty to the writer's liquid balance.
        let entry = validatorNodeEntryBuffer;
        if (deductedStakedBalance.greaterThan(BALANCE_ZERO)) {
            const currentBalance = toBalance(decodedValidatorNodeEntry.balance);
            if (currentBalance === null) {
                return this._failApply(`Invalid balance for validator address: ${validatorAddressString}`);
            }

            const newBalance = currentBalance.add(deductedStakedBalance);
            if (newBalance === null) {
                return this._failApply(`Failed to add remaining staked balance to balance for validator address: ${validatorAddressString}`);
            }

            entry = newBalance.update(entry);
            if (!isBufferValid(entry, NODE_ENTRY_SIZE)) {
                return this._failApply(`Failed to update node entry with new balance for validator address: ${validatorAddressString}`);
            }
        }

        const unstakedEntry = nodeEntryUtils.setStakedBalance(entry, BALANCE_ZERO.value);
        if (!isBufferValid(unstakedEntry, NODE_ENTRY_SIZE)) {
            return this._failApply(`Failed to update node entry with new staked balance for validator address: ${validatorAddressString}`);
        }

        const downgradedEntry = nodeEntryUtils.setRole(unstakedEntry, nodeRoleUtils.NodeRole.WHITELISTED);
        if (!isBufferValid(downgradedEntry, NODE_ENTRY_SIZE)) {
            return this._failApply(`Failed to downgrade validator to whitelisted for address: ${validatorAddressString}`);
        }

        return this._successApply([
            { type: ChangeType.REMOVE_WRITER, key: writingKeyBuffer },
            putChange(validatorAddressString, downgradedEntry)
        ]);
    }

    async _applyGetLicenseCount(batch) {
        return await this._getEntryApply(EntryType.LICENSE_COUNT, batch)
    }

    async _applyAssignNewLicense(batch) {
        const count = await this._applyGetLicenseCount(batch);
        if (count !== null && !isBufferValid(count, LICENSE_BYTE_LENGTH)) {
            return { reason: 'Invalid license count.' };
        }

        const current = count === null ? 0 : lengthEntryUtils.decodeBE(count);
        if (current === UINT32_MAX) return { reason: 'Cannot increment the license count.' };

        const id = current + 1;
        if (await this._getEntryApply(EntryType.LICENSE_INDEX + id, batch) !== null) {
            return { reason: 'License index already occupied.' };
        }
        const value = safeWriteUInt32BE(id);
        if (!isBufferValid(value, LICENSE_BYTE_LENGTH)) return { reason: 'Failed to encode the license.' };
        return { id, value };
    }
};
