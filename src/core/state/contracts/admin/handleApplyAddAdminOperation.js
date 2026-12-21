import b4a from 'b4a';
import { ADMIN_INITIAL_BALANCE, ADMIN_INITIAL_STAKED_BALANCE, EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER, safeWriteUInt32BE } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { putChange } from '../ApplyChanges.js';

export const handleApplyAddAdminOperation = baseState => class extends baseState {

    /** @returns {Promise<import('../SharedApply.js').PreparedOperation>} */
    async _handleApplyAddAdminOperation(op, view, base, node, batch) {
        /*
            ADD ADMIN OPERATION INITIALIZES THE NETWORK. THIS OPERATION CAN BE PERFORMED ONLY ONCE, AND THE NETWORK CREATOR
            DOES NOT HAVE TO PAY A FEE IN THIS CASE. ATTENTION: IF ANY VALIDATOR ATTEMPTS THIS OPERATION AFTER THE NETWORK
            INITIALIZATION, THEIR STAKED BALANCE WILL BE REDUCED (PUNISHMENT).
        */

        if (!this._stateValidationSchema.validateCoreAdminOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        // Extract and validate the requester address (admin)
        const adminAddressBuffer = op.address;
        const adminAddressString = addressUtils.bufferToAddress(adminAddressBuffer, this._config.addressPrefix);
        if (adminAddressString === null) {
            return this._failApply("Requester address is invalid.");
        }

        // Validate requester admin public key (admin)
        const adminPublicKey = tracCryptoApi.address.decodeSafe(adminAddressString);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Error while decoding requester public key.");
        }

        // Check if the operation is being performed by the bootstrap node - the original deployer of the Trac Network
        if (!b4a.equals(node.from.key, this._config.bootstrap) || !b4a.equals(op.cao.iw, this._config.bootstrap)) {
            return this._failApply("Node is not a bootstrap node.");
        }

        // recreate requester message
        const requesterMessage = createMessage(
            this._config.networkId,
            op.cao.txv,
            op.cao.iw,
            op.cao.in,
            OperationType.ADD_ADMIN
        );

        if (requesterMessage.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        const hash = await tracCryptoApi.hash.blake3Safe(requesterMessage);
        if (!b4a.equals(hash, op.cao.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        // verify signature
        const isMessageVerified = tracCryptoApi.signature.verify(op.cao.is, op.cao.tx, adminPublicKey);
        const txHashHexString = op.cao.tx.toString('hex');
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.cao.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        const writerKeyHex = op.cao.iw.toString('hex');
        const registeredOwner = await this._getRegisteredWriterKeyApply(batch, writerKeyHex);
        if (registeredOwner !== null) {
            return this._failApply("Writer key already exists.");
        }

        const adminEntryExists = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntryExists !== null) {
            return this._failApply("Admin entry already exists.");
        }

        // Check if the operation has already been applied
        const opEntry = await this._getEntryApply(txHashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        const license = await this._applyAssignNewLicense(batch);
        if (license.reason) return this._failApply(license.reason);

        const initializedNodeEntry = nodeEntryUtils.init(
            op.cao.iw, nodeRoleUtils.NodeRole.INDEXER, ADMIN_INITIAL_BALANCE, license.value, ADMIN_INITIAL_STAKED_BALANCE
        );
        if (!isBufferValid(initializedNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to initialize node entry.");
        }

        const newAdminEntry = adminEntryUtils.encode(adminAddressBuffer, op.cao.iw, this._config.addressPrefix);
        if (!isBufferValid(newAdminEntry, adminAddressBuffer.length + op.cao.iw.length)) {
            return this._failApply("Failed to create admin entry.");
        }

        const writersIndex = await this._updateWritersIndex(batch);
        if (writersIndex === null) return this._failApply("Cannot increment the writer count.");
        const { length, incrementedLength } = writersIndex;

        // The bootstrap writer is already a member of Autobase.
        const changes = [
            putChange(EntryType.LICENSE_COUNT, license.value),
            putChange(EntryType.LICENSE_INDEX + license.id, adminAddressBuffer),
            putChange(adminAddressString, initializedNodeEntry),
            putChange(EntryType.WRITER_ADDRESS + writerKeyHex, adminAddressBuffer),
            putChange(EntryType.WRITERS_INDEX + length, adminAddressBuffer),
            putChange(EntryType.WRITERS_LENGTH, incrementedLength),
            putChange(EntryType.ADMIN, newAdminEntry),
            putChange(EntryType.INITIALIZATION, safeWriteUInt32BE(1)),
            putChange(txHashHexString, node.value)
        ];
        return this._successApply(changes, `Admin added addr:wk:tx - ${adminAddressString}:${writerKeyHex}:${txHashHexString}`);
    }
};
