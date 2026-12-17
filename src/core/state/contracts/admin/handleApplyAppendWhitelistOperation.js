/*
 * This note applies only to the `if (nodeEntry === null)` branch in `_handleApplyAppendWhitelistOperation`.
 * Here, `nodeEntryUtils.init` uses `ZERO_WK` as a placeholder for the new node's writing key.
 *
 * wk = 00000000000000000000000000000000 on ed25519 is point P.
 * P = (19681161376707505956807079304988542015446066515923890162744021073123829784752,0).
 * This point belongs to the curve but is not a valid point.
 * Point P belongs to the torsion subgroup E(Fp)_TOR of the curve.
 *
 * Yes, you could theoretically (easily) forge a signature on this point.
 * No, you don’t need to worry about it.
 *
 * Why? Because `wk` is only used as an identifier in our network:
 * 1. Trac pair of keys is higher in hierarchy.
 * 2. Our network leverages Libsodium, a robust cryptographic library that enforces stringent checks:
 *     - Anyone attempting to create a node with such a key won't be able to participate in our network.
 *     - If an attacker tries to use a small order key, signature
 *     verification fails due to checks that reject such keys;
 *     - The cofactor is always cleared when generating keys,
 *     thanks to a process called clamping, which forces private keys
 *     to lie in the prime-order subgroup by fixing certain bits.
 *     This protects against attacks involving small-order points;
 * 3. Even if you are assigned this specific wk (the all-zero identifier), you can rest assured
 * that you won't be able to perform any network actions with it. You can only directly participate
 * in the network if you possess a valid wk. As an indirect user, this characteristic doesn't affect you.
 */

import b4a from 'b4a';
import { EntryType, OperationType } from '../../../../utils/constants.js';
import tracCryptoApi from 'trac-crypto-api';
import { createMessage, isBufferValid, NULL_BUFFER, ZERO_WK } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import adminEntryUtils from '../../utils/adminEntry.js';
import nodeEntryUtils, { ZERO_BALANCE } from '../../utils/nodeEntry.js';
import nodeRoleUtils from '../../utils/roles.js';
import { putChange } from '../ApplyChanges.js';
import { BALANCE_FEE, toBalance } from '../../utils/balance.js';

/**
 * @typedef {{ get(key: string): Promise<{ value: Buffer } | null> }} ReadOnlyView
 * @typedef {{ readonly system: { readonly indexers: readonly { readonly key: Buffer }[] } }} ReadOnlyBase
 * @typedef {{ tx: Buffer, txv: Buffer, ia: Buffer, in: Buffer, is: Buffer }} AdminControl
 */

/**
 * @param {ReturnType<typeof import('../SharedApply.js').sharedApply>} baseState
 */
export const handleApplyAppendWhitelistOperation = baseState => class extends baseState {

    /**
     * @param {{ type: number, address: Buffer, aco: AdminControl }} op
     * @param {ReadOnlyView} view
     * @param {ReadOnlyBase} base
     * @param {{ from: { key: Buffer }, value: Buffer }} node
     * @param {ReadOnlyView} batch Includes writes from earlier operations in the same batch.
     * @returns {Promise<import('../SharedApply.js').PreparedOperation>}
     * @throws {Error} If a batch read fails.
     */
    async _handleApplyAppendWhitelistOperation(op, view, base, node, batch) {
        if (!this._stateValidationSchema.validateAdminControlOperation(op)) {
            return this._failApply("Contract schema validation failed.");
        }

        if (!b4a.isBuffer(node.value) || node.value.length === 0) {
            return this._failApply("Invalid whitelist payload.");
        }

        // Validate the recipient address
        const adminAddressBuffer = op.address;
        const adminAddressString = addressUtils.bufferToAddress(adminAddressBuffer, this._config.addressPrefix);
        if (adminAddressString === null) {
            return this._failApply("Recipient address is invalid.");
        }
        // Validate recipient public key
        const requesterAdminPublicKey = tracCryptoApi.address.decodeSafe(adminAddressString);
        if (b4a.equals(requesterAdminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode recipient public key.");
        }

        // Retrieve and decode the admin entry to verify the operation is initiated by an admin
        const adminEntry = await this._getEntryApply(EntryType.ADMIN, batch);
        if (adminEntry === null) {
            return this._failApply("Failed to verify admin entry.");
        }

        const decodedAdminEntry = adminEntryUtils.decode(adminEntry, this._config.addressPrefix);
        if (decodedAdminEntry === null) {
            return this._failApply("Failed to decode admin entry.");
        }

        if (!this._isAdminApply(decodedAdminEntry, node)) {
            return this._failApply("Node is not allowed to perform this operation. (ADMIN ONLY)");
        }

        // Extract admin entry
        const adminAddress = decodedAdminEntry.address;
        const adminPublicKey = tracCryptoApi.address.decodeSafe(adminAddress);
        if (b4a.equals(adminPublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode admin public key.");
        }

        //admin consistency check
        if (!b4a.equals(adminPublicKey, requesterAdminPublicKey)) {
            return this._failApply("System admin and node public keys do not match.");
        }

        // Extract and validate the network prefix from the node's address
        const nodeAddressBuffer = op.aco.ia;

        const nodeAddressString = addressUtils.bufferToAddress(nodeAddressBuffer, this._config.addressPrefix);
        if (nodeAddressString === null) {
            return this._failApply("Failed to verify node address.");
        }
        const nodePublicKey = tracCryptoApi.address.decodeSafe(nodeAddressString);
        if (b4a.equals(nodePublicKey, NULL_BUFFER)) {
            return this._failApply("Failed to decode node public key.");
        }

        // verify signature
        const message = createMessage(
            this._config.networkId,
            op.aco.txv,
            op.aco.ia,
            op.aco.in,
            OperationType.APPEND_WHITELIST
        );
        if (message.length === 0) {
            return this._failApply("Invalid requester message.");
        }

        // verify signature
        const hash = await tracCryptoApi.hash.blake3Safe(message);
        if (!b4a.equals(hash, op.aco.tx)) {
            return this._failApply("Message hash does not match the tx_hash.");
        }

        const isMessageVerified = tracCryptoApi.signature.verify(op.aco.is, op.aco.tx, adminPublicKey);
        if (!isMessageVerified) {
            return this._failApply("Failed to verify message signature.");
        }

        const hashHexString = op.aco.tx.toString('hex');

        // verify tx validity - prevent deferred execution attack
        const indexersSequenceState = await this._getIndexerSequenceStateApply(base);
        if (indexersSequenceState === null) {
            return this._failApply("Indexer sequence state is invalid.");
        }

        if (!b4a.equals(op.aco.txv, indexersSequenceState)) {
            return this._failApply("Transaction was not executed.");
        }

        // Check if the operation has already been applied
        const opEntry = await this._getEntryApply(hashHexString, batch);
        if (opEntry !== null) {
            return this._failApply("Operation has already been applied.");
        }

        // Retrieve the node entry to check its current role
        const nodeEntry = await this._getEntryApply(nodeAddressString, batch);
        const decodedNodeEntry = nodeEntry === null ? null : nodeEntryUtils.decode(nodeEntry);
        if (nodeEntry !== null && decodedNodeEntry === null) {
            return this._failApply("Failed to decode node entry.");
        }
        if (decodedNodeEntry?.isWhitelisted) {
            return this._failApply("Node already whitelisted.");
        }

        let adminNodeEntry = null;
        let adminBalance = null;
        if (await this._isApplyInitalizationDisabled(batch)) {
            // Fee
            adminNodeEntry = await this._getEntryApply(adminAddressString, batch);
            if (adminNodeEntry === null) {
                return this._failApply("Failed to validate admin entry.");
            }

            const adminAccount = nodeEntryUtils.decode(adminNodeEntry)
            if (adminAccount === null) {
                return this._failApply("Failed to decode admin entry.");
            }

            adminBalance = toBalance(adminAccount.balance)
            if (adminBalance === null) {
                return this._failApply("Invalid admin balance.");
            }

            if (!adminBalance.greaterThanOrEquals(BALANCE_FEE)) {
                return this._failApply("Insufficient admin balance.");
            }
        }

        // Restoring a banned account keeps its existing license.
        let license = null;
        if (decodedNodeEntry === null || b4a.equals(decodedNodeEntry.license, nodeEntryUtils.ZERO_LICENSE)) {
            license = await this._applyAssignNewLicense(batch);
            if (license.reason) return this._failApply(license.reason);
        }

        // Prepare the updated entries in memory.
        let updatedAdminEntry = null;
        if (adminBalance !== null) {
            const newAdminBalance = adminBalance.sub(BALANCE_FEE)

            if (newAdminBalance === null) {
                return this._failApply("Failed to apply fee to admin balance.");
            }
            updatedAdminEntry = newAdminBalance.update(adminNodeEntry)

            if (!isBufferValid(updatedAdminEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
                return this._failApply("Failed to update admin entry.");
            }
        }

        const newLicense = license?.value ?? null;
        let updatedNodeEntry;
        if (nodeEntry === null) {
            // If the node entry does not exist, create a new whitelisted node entry
            updatedNodeEntry = nodeEntryUtils.init(ZERO_WK, nodeRoleUtils.NodeRole.WHITELISTED, ZERO_BALANCE, newLicense);
        } else {
            const editedNodeEntry = nodeEntryUtils.setRole(nodeEntry, nodeRoleUtils.NodeRole.WHITELISTED);

            if (editedNodeEntry === null) {
                return this._failApply("Failed to edit node entry.");
            }

            updatedNodeEntry = newLicense === null ? editedNodeEntry : nodeEntryUtils.setLicense(editedNodeEntry, newLicense);
        }

        if (!isBufferValid(updatedNodeEntry, nodeEntryUtils.NODE_ENTRY_SIZE)) {
            return this._failApply("Failed to prepare whitelisted node entry.");
        }

        // Preserve the order of writes in the Hyperbee view.
        const changes = [];
        if (updatedAdminEntry !== null) {
            changes.push(putChange(adminAddressString, updatedAdminEntry));
        }
        if (license !== null) {
            changes.push(putChange(EntryType.LICENSE_COUNT, license.value));
            changes.push(putChange(EntryType.LICENSE_INDEX + license.id, nodeAddressBuffer));
        }
        changes.push(putChange(nodeAddressString, updatedNodeEntry));
        changes.push(putChange(hashHexString, node.value));

        // Only whitelisted node will be able to become a writer/indexer.
        return this._successApply(changes);
    }
};
