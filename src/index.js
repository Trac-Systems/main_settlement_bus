import ReadyResource from "ready-resource";
import Corestore from "corestore";
import tracCryptoApi from "trac-crypto-api";
import b4a from "b4a";
import _ from "lodash";
import { sleep, isHexString } from "./utils/helpers.js";
import { applyStateMessageFactory } from "./messages/state/applyStateMessageFactory.js";
import { isAddressValid, bufferToAddress } from "./core/state/utils/address.js";
import Network from "./core/network/Network.js";
import State from "./core/state/State.js";
import {
    WHITELIST_SLEEP_INTERVAL,
    BOOTSTRAP_HEXSTRING_LENGTH,
    BALANCE_MIGRATION_SLEEP_INTERVAL,
    WHITELIST_FILEPATH,
    WHITELIST_MIGRATION_DIR,
    NetworkResultCode,
    OperationType,
    EntryType,
    HTLC_LOCK_ID_BYTE_LENGTH,
    ConsensusVersion,
    MAX_VDF_DIFFICULTY,
    VDF_PROOF_BYTE_LENGTHS
} from "./utils/constants.js";
import { decimalStringToBigInt, bigIntTo16ByteBuffer, bufferToBigInt, bigIntToDecimalString } from "./utils/amountSerialization.js"
import {
    normalizeDecodedPayloadForJson,
    normalizeTransactionOperation,
    normalizeTransferOperation,
    normalizeMessageByOperationType
} from "./utils/normalizers.js";
import { operationToPayload } from "./utils/applyOperations.js";
import PartialHtlcValidator from "./core/network/protocols/validators/shared/validators/PartialHtlcValidator.js";
import { getResultCode, V1ProtocolError } from "./core/network/protocols/validators/v1/V1ProtocolError.js";
import * as escrowEntryUtils from "./core/state/utils/escrowEntry.js";
import fileUtils from './utils/fileUtils.js';
import migrationUtils from './utils/migrationUtils.js';
import {
    encodeApplyOperation,
    encodeConsensusConfig,
    safeDecodeApplyOperation,
    safeEncodeApplyOperation,
    decodeEpochRecord
} from "./codecs/apply/applyOperationCodec.js";
import { encodeVdfConfig } from "./codecs/consensus/v1/vdfConfigCodec.js";
import PartialTransactionValidator from "./core/network/protocols/validators/shared/validators/PartialTransactionValidator.js";
import PartialTransferValidator from "./core/network/protocols/validators/shared/validators/PartialTransferValidator.js";
import { BroadcastError, ValidationError } from "./utils/errors.js";
import { uint8ToBuffer, uint16ToBuffer, uint32ToBuffer } from "./utils/buffer.js";
import { ReplicationStallGuard } from "./core/network/services/ReplicationStallGuard.js";
import { VDF_INTERRUPTED } from "./core/consensus/services/VDFVerifier.js";
import { hypercoreStallfixLine, hypercoreStallfixStatus } from "./utils/hypercoreStallfix.js";

const WHITELIST_CONFIRMATION_ATTEMPTS = 5;

export class MainSettlementBus extends ReadyResource {
    #store;
    #wallet;
    #network;
    #state;
    #config
    #replicationGuard = null;
    #servicesOpening = null;
    #reopenRequested = false;
    #lastInterruptAt = 0;
    #reopenDelaySeconds = 1;
    #whitelistRunning = false;

    /**
     * @param {import("./config/config.js").Config} config
     * @param {import("trac-wallet").Wallet | undefined} wallet
     **/
    constructor(config, wallet = undefined) {
        super();
        this.#config = config
        this.#wallet = wallet;
        this.#store = new Corestore(this.#config.storesFullPath);
    }

    get config() {
        return this.#config
    }

    get state() {
        return this.#state;
    }

    get network() {
        return this.#network;
    }

    get wallet() {
        if (!this.#config.enableWallet) {
            return undefined;
        }
        return this.#wallet;
    }

    async _open() {
        try {
            await this.#initialize();
        } catch (error) {
            // ready-resource skips _close() when _open() rejects.
            await this.#closeResources().catch(closeError => {
                console.error('Failed to clean up after MSB startup:', closeError);
            });
            throw error;
        }
    }

    async #initialize() {
        this.#servicesOpening = this.#startServices();
        await this.#servicesOpening;
        if (this.closing) return;

        if (this.#wallet) {
            this.#printWalletInfo();
        }

        const adminEntry = await this.#state.getAdminEntry();
        if (this.closing) return;
        await this.#setUpRoleAutomatically(adminEntry);

        console.log(`isIndexer: ${this.#state.isIndexer()}`);
        console.log(`isWriter: ${this.#state.isWritable()}`);
        console.log("MSB Unsigned Length:", this.#state.getUnsignedLength());
        console.log("MSB Signed Length:", this.#state.getSignedLength());

        if (this.#wallet) {
            await this.#printBalance();
        }
    }

    async #openServices() {
        this.#state = new State(this.#store, this.#wallet, this.#config);
        this.#state.base.on?.('interrupt', this.#onInterrupt);
        await this.#state.ready();
        if (this.closing || this.#reopenRequested) return;
        this.#network = new Network(this.#state, this.#store, this.#config, this.#wallet);
        await this.#network.ready();
        if (this.closing || this.#reopenRequested) return;

        console.log(hypercoreStallfixLine('MSB', this.#state.base.core));
        this.#replicationGuard = new ReplicationStallGuard(this.#state.base, () => this.#network?.swarm ?? null, {
            timeout: this.#config.replicationStallTimeout,
            refresh: () => this.#network?.swarm?.status?.(this.#config.channel)?.refresh?.()
        });
        this.#replicationGuard.start();
    }

    #onInterrupt = reason => {
        if (reason !== VDF_INTERRUPTED || this.closing) return;
        this.#reopenRequested = true;
        if (!this.opening || this.#servicesOpening) return;
        this.#servicesOpening = this.opening.then(() => this.#startServices()).catch(error => {
            console.error('Unable to reopen MSB after VDF interruption', error);
            this.close().catch(closeError => console.error('MSB shutdown failed', closeError));
        });
    };

    // An interrupted Autobase cannot be resumed. Recreate its dependent services
    // together, replay the stored feed and never resubmit a local transaction.
    async #startServices() {
        try {
            if (!this.#reopenRequested) await this.#openServices();
            while (this.#reopenRequested && !this.closing) {
                this.#reopenRequested = false;
                // Back off across repeated interruptions, including ones triggered by replay.
                const now = Date.now();
                this.#reopenDelaySeconds = now - this.#lastInterruptAt < 60_000
                    ? Math.min(30, this.#reopenDelaySeconds * 2) : 1;
                this.#lastInterruptAt = now;
                console.error(`VDF verification interrupted apply. Reopening MSB in ${this.#reopenDelaySeconds}s.`);
                await this.#closeResources();
                for (let i = 0; i < this.#reopenDelaySeconds && !this.closing; i++) await sleep(1000);
                if (this.closing) return;
                this.#store = new Corestore(this.#config.storesFullPath);
                this.#network = null;
                await this.#openServices();
            }
        } finally {
            this.#servicesOpening = null;
        }
    }

    close() {
        if (this.closing) return this.closing;
        const closing = super.close();
        // ready-resource waits for initial startup before _close(), which in turn
        // waits for recovery. Cancel now so neither wait depends on a stalled verifier.
        if (this.#store && (!this.opened || this.#servicesOpening)) {
            this.#state?.closeVdfVerifiers?.().catch(error => {
                console.error('Failed to cancel VDF verification during shutdown', error);
            });
        }
        return closing;
    }

    async _close() {
        console.log("Closing everything gracefully... This may take a moment.");
        await this.#servicesOpening;
        await this.#closeResources();
    }

    async #closeResources() {
        if (!this.#store) return;
        this.#replicationGuard?.stop();
        this.#state?.base?.off?.('interrupt', this.#onInterrupt);
        let failure;
        try {
            await this.#state?.closeVdfVerifiers?.();
        } catch (error) {
            failure = error;
        }
        // Release the store even if an earlier component fails to close.
        for (const resource of [this.#network, this.#state, this.#store]) {
            if (!resource) continue;
            try {
                await resource.close();
                await sleep(100);
            } catch (error) {
                failure ??= error;
            }
        }
        this.#store = null;
        if (failure) throw failure;
    }

    /**
     * Replication health: whether the loaded Hypercore carries the stall fix, and the stall guard state
     * ('ok' | 'behind' | 'stalled'). Read-only.
     */
    replicationStatus() {
        return {
            hypercoreStallfix: hypercoreStallfixStatus(this.#state?.base?.core, this.#store),
            stall: this.#replicationGuard?.status() ?? null,
            connections: this.#network?.swarm?.connections?.size ?? 0
        };
    }

    async destroy() {
        return await this.close();
    }

    async broadcastPartialTransaction(partialTransactionPayload) {
        return await this.#network.validatorMessageOrchestrator.send(partialTransactionPayload);
    }

    async htlcLock(payload) {
        if (payload?.type !== OperationType.HTLC_LOCK) {
            throw new ValidationError('HTLC lock payload is required.');
        }
        return this.broadcastTransaction(payload);
    }

    async htlcClaim(payload) {
        if (payload?.type !== OperationType.HTLC_CLAIM) {
            throw new ValidationError('HTLC claim payload is required.');
        }
        return this.broadcastTransaction(payload);
    }

    async htlcRefund(payload) {
        if (payload?.type !== OperationType.HTLC_REFUND) {
            throw new ValidationError('HTLC refund payload is required.');
        }
        return this.broadcastTransaction(payload);
    }

    async getHtlc(lockId, confirmed = true) {
        if (typeof lockId !== 'string' || lockId.length !== HTLC_LOCK_ID_BYTE_LENGTH * 2 || !isHexString(lockId)) {
            throw new ValidationError('Invalid HTLC lock ID.');
        }
        const normalizedId = lockId.toLowerCase();
        const key = EntryType.HTLC_ESCROW + normalizedId;
        const entry = confirmed ? await this.#state.getSigned(key) : await this.#state.get(key);
        if (!entry) return null;

        const escrow = escrowEntryUtils.decode(entry, this.#config.addressPrefix);
        if (!escrow || b4a.toString(escrow.lockId, 'hex') !== normalizedId) {
            throw new Error('Stored HTLC escrow is invalid.');
        }
        const address = value => value ? bufferToAddress(value, this.#config.addressPrefix) : null;
        const hex = value => value ? b4a.toString(value, 'hex') : null;
        return {
            lockId: normalizedId,
            status: Object.keys(escrowEntryUtils.Status).find(name => escrowEntryUtils.Status[name] === escrow.status),
            lockerAddress: address(escrow.lockerAddress),
            claimRecipientAddress: address(escrow.claimRecipientAddress),
            refundRecipientAddress: address(escrow.refundRecipientAddress),
            amount: bufferToBigInt(escrow.amount).toString(),
            additionalFeeAmount: bufferToBigInt(escrow.additionalFeeAmount).toString(),
            additionalFeeRecipientAddress: address(escrow.additionalFeeRecipientAddress),
            hashLock: hex(escrow.hashLock),
            refundEpoch: escrow.refundEpoch.readBigUInt64BE(0).toString(),
            metadata: hex(escrow.metadata),
            preimage: hex(escrow.preimage),
        };
    }

    async validateTransfer(payload) {
        const partialTransferValidator = new PartialTransferValidator(this.#state, null, this.#config);
        return await partialTransferValidator.validate(payload);
    }

    // Used by peer simulation
    async validateTransaction(payload) {
        const partialTransactionValidator = new PartialTransactionValidator(this.#state, null, this.#config);
        return await partialTransactionValidator.validate(payload);
    }

    async validateHtlc(payload) {
        const validator = new PartialHtlcValidator(this.#state, null, this.#config);
        return validator.validate(payload);
    }

    async broadcastTransaction(payload) {
        if (!payload) {
            throw new ValidationError("Transaction payload is required for broadcasting.");
        }

        let normalizedPayload;
        let hash;

        if (payload.type === OperationType.TRANSFER) {
            normalizedPayload = normalizeTransferOperation(payload, this.#config);
            await this.validateTransfer(normalizedPayload);
            hash = b4a.toString(normalizedPayload.tro.tx, "hex");
        } else if (payload.type === OperationType.TX) {
            normalizedPayload = normalizeTransactionOperation(payload, this.#config);
            try {
                await this.validateTransaction(normalizedPayload);
            } catch (error) {
                if (getResultCode(error) === NetworkResultCode.RESULT_CODE_TX_EXPIRED) throw error;
                // Preserve the existing RPC response for other TX validation errors.
                throw new ValidationError("Invalid transaction payload.");
            }
            hash = b4a.toString(normalizedPayload.txo.tx, "hex");
        } else if ([OperationType.HTLC_LOCK, OperationType.HTLC_CLAIM, OperationType.HTLC_REFUND].includes(payload.type)) {
            try {
                normalizedPayload = normalizeMessageByOperationType(payload, this.#config);
            } catch (error) {
                throw new ValidationError(error.message || 'Invalid HTLC payload.');
            }
            try {
                await this.validateHtlc(normalizedPayload);
            } catch (error) {
                if (error instanceof V1ProtocolError) throw new ValidationError(error.message);
                throw error;
            }
            hash = b4a.toString(normalizedPayload[operationToPayload(payload.type)].tx, 'hex');
        } else {
            throw new ValidationError('Unsupported transaction operation.');
        }

        const success = await this.broadcastPartialTransaction(payload);
        if (!success) {
            throw new BroadcastError("Failed to broadcast transaction after multiple attempts.");
        }

        const isConfirmed = await this.#state.waitForUnsigned(
            hash,
            this.#config.messageValidatorResponseTimeout,
            100
        );
        if (!isConfirmed) {
            throw new BroadcastError("Failed to broadcast transaction after multiple attempts.");
        }

        return {
            signedLength: this.#state.getSignedLength(),
            unsignedLength: this.#state.getUnsignedLength(),
            tx: hash
        };
    }

    async #setUpRoleAutomatically() {
        if (!this.#state.isWritable() && this.#config.enableRoleRequester) {
            setTimeout(async () => {
                await this.requestWriterRole(true);
            }, 5_000);
            await sleep(5_000);
        }
    }

    isAdmin(adminEntry) {
        if (!adminEntry || !this.#config.enableWallet) return false;
        return this.#wallet.address === adminEntry.address && b4a.equals(adminEntry.wk, this.#state.writingKey)
    }

    async #isAllowedToRequestRole(adminEntry, nodeEntry) {
        return nodeEntry?.isWhitelisted && !this.isAdmin(adminEntry);
    }

    async getConfirmedTxInfo(txHash) {
        const payload = await this.#state.getSigned(txHash);
        if (!payload) return null

        const decoded = safeDecodeApplyOperation(payload);
        if (!decoded) {
            throw new Error(`Failed to decode payload for transaction hash: ${txHash}`);
        }

        return { payload, decoded }
    }

    async getUnconfirmedTxInfo(txHash) {
        const payload = await this.#state.get(txHash);
        if (!payload) return null

        const decoded = safeDecodeApplyOperation(payload);
        if (!decoded) {
            throw new Error(`Failed to decode payload for transaction hash: ${txHash}`);
        }

        return { payload, decoded }
    }

    handleGetFee() {
        const fee = this.#state.getFee();
        return bufferToBigInt(fee);
    }

    async getBalance(address, confirmed = true) {
        const nodeEntry = confirmed
            ? await this.#state.getNodeEntry(address)
            : await this.#state.getNodeEntryUnsigned(address);

        if (!nodeEntry) {
            return undefined;
        }

        return {
            address,
            balance: bufferToBigInt(nodeEntry.balance).toString(),
        };
    }

    async getTxv() {
        const txv = await this.#state.getCurrentTxv();
        return txv.toString("hex");
    }

    getConfirmedLength() {
        return this.#state.getSignedLength();
    }

    getUnconfirmedLength() {
        return this.#state.getUnsignedLength();
    }

    async verifyDag() {
        try {
            const activeWriters = await this.#state.getActiveWriterCount();
            let dagView = await this.#state.base.view.core.treeHash();
            let lengthdagView = this.#state.base.view.core.length;
            let dagSystem = await this.#state.base.system.core.treeHash();
            let lengthdagSystem = this.#state.base.system.core.length;

            console.log("---------- node & network stats ----------");
            console.log("wallet.publicKey:", this.#wallet?.publicKey?.toString("hex") ?? "unset");
            console.log("wallet.address:", this.#wallet?.address ?? "unset");
            console.log("msb.writerKey:", this.#state?.writingKey ? this.#state.writingKey.toString("hex") : "unset");
            console.log("swarm.connections.size:", this.#network?.swarm?.connections?.size || 0);
            console.log("base.view.core.signedLength:", this.#state.base.view.core.signedLength ?? "unset");
            console.log("base.view.core.length:", this.#state.base.view.core.length ?? "unset");
            console.log("base.signedLength", this.#state.base.signedLength ?? "unset");
            console.log("base.indexedLength", this.#state.base.indexedLength ?? "unset");
            console.log("base.linearizer.indexers.length", this.#state.base.linearizer?.indexers?.length ?? "unset");
            console.log(`base.key: ${this.#state.base.key ? this.#state.base.key.toString("hex") : "unset"}`);
            console.log("discoveryKey:", this.#state.base.discoveryKey ? b4a.toString(this.#state.base.discoveryKey, "hex") : "unset");
            console.log(`VIEW Dag: ${dagView ? dagView.toString("hex") : "unset"} (length: ${lengthdagView || 0})`);
            console.log(`SYSTEM Dag: ${dagSystem ? dagSystem.toString("hex") : "unset"} (length: ${lengthdagSystem || 0})`);
            console.log("Active Writers (including admin, excluding other indexers):", activeWriters);
            console.log("---------- flags ----------");
            console.log(`isIndexer: ${this.#state?.isIndexer?.() ?? "unset"}`);
            console.log(`isWriter: ${this.#state?.isWritable?.() ?? "unset"}`);
            const replication = this.replicationStatus();
            console.log("---------- replication ----------");
            console.log(`hypercoreStallfix: ${replication.hypercoreStallfix.patched ? replication.hypercoreStallfix.marker : "NOT ACTIVE"}` +
                ` (expired requests: ${replication.hypercoreStallfix.expiredRequests ?? "n/a"}, timed pauses: ${replication.hypercoreStallfix.invalidOperationPauses ?? "n/a"})`);
            console.log(`replicationStall: ${replication.stall?.state ?? "off"} (reconnects: ${replication.stall?.reconnects ?? 0})`);
        } catch (error) {
            console.error("Error during DAG monitoring:", error.message);
        }
    }

    printHelp() {
        if (this.#config.isAdminMode) {
            console.log("🚨 WARNING: IF YOU ARE NOT AN ADMIN, DO NOT USE THE COMMANDS BELOW! YOU RISK LOSING YOUR FUNDS! 🚨");
            console.log("\nAdmin commands:");
            console.log("- /add_admin: Register admin entry with bootstrap key (initial setup), or use --recovery flag to recover admin role");
            console.log("- /balance_migration: Perform balance migration with the given initial balances CSV file");
            console.log("- /add_whitelist: Add all specified whitelist addresses. If initialization is enabled, no fee is required.");
            console.log("- /disable_initialization: Disable further balance initializations and whitelisting");
            console.log("- /add_indexer <address>: Change a role of the selected writer node to indexer role. Charges a fee.");
            console.log("- /remove_indexer <address>: Change a role of the selected indexer node to default role. Charges a fee.");
            console.log("- /ban_writer <address>: Demote a whitelisted writer to default role and remove it from the whitelist. Charges a fee.");
            console.log("- /init_genesis: Initialize genesis epoch.");
            console.log("- /set_consensus_config: Set new configuration data for a specific consensus schema version from JSON.");
            console.log("- /set_vdf_params: Update VDF difficulty and discriminant bit size.");
        }
        console.log("Available commands:");
        console.log("- /add_writer: Add yourself as a validator to this MSB once whitelisted. Requires a fee + 10x the fee as a stake in $TNK.");
        console.log("- /remove_writer: Remove yourself from this MSB. Requires a fee, and the stake will be refunded.");
        console.log("- /node_status <address>: Get network information about a node with the given address.");
        console.log("- /stats: Check system stats such as writing key, DAG, etc.");
        console.log("- /deployment <subnetwork_bootstrap> <channel>: Deploy a subnetwork with the given bootstrap. If channel is not provided, a random one will be generated. Requires a fee.");
        console.log("- /get_deployment <subnetwork_bootstrap>: Get information about a subnetwork deployment with the given bootstrap.");
        console.log("- /transfer <to_address> <amount>: Transfer the specified amount to the given address. Requires a fee.");
        console.log("- /get_tx_info <tx_hash>: Get information about a transaction with the given hash.");
        console.log("- /get_validator_addr <writing_key>: Get the validator address mapped to the given writing key.");
        console.log("- /get_balance <address> <confirmed>: Get the balance of the node with specified address (confirmed = true is default)");
        console.log("- /exit: Exit the program.");
        console.log("- /help: Display this help.");
    }

    #printWalletInfo() {
        console.log("");
        console.log("#####################################################################################");
        console.log("# MSB Address:   ", this.#wallet.address, " #");
        console.log("# MSB Writer:    ", this.#state.writingKey.toString("hex"), "#");
        console.log("#####################################################################################");
    }

    async #printBalance() {
        const nodeEntry = await this.#state.getNodeEntry(this.#wallet.address);
        const balance = nodeEntry ? bigIntToDecimalString(bufferToBigInt(nodeEntry.balance)) : "0";
        console.log(`Balance: ${balance}`);
    }

    async getTxHashes(start, end) {
        const hashes = await this.#state.confirmedTransactionsBetween(start, end);
        return { hashes };
    }

    async getTxDetails(hash) {
        const rawPayload = await this.getConfirmedTxInfo(hash);
        if (!rawPayload) {
            return null;
        }

        return normalizeDecodedPayloadForJson(rawPayload.decoded, this.#config);
    }

    async fetchBulkTxPayloads(hashes) {
        const response = { results: [], missing: [] };
        const results = await Promise.all(hashes.map(async (hash) => {
            const transaction = await this.getConfirmedTxInfo(hash);
            if (transaction) return transaction.decoded;

            const epochRecord = await this.#state.getEpochProof(hash);
            if (epochRecord === null) return null;

            // This hash identifies the stored epoch record, not an original transaction.
            return { type: OperationType.SET_EPOCH, seo: decodeEpochRecord(epochRecord) };
        }));

        results.forEach((result, index) => {
            const hash = hashes[index];
            if (!result) {
                response.missing.push(hash);
                return;
            }

            const decodedResult = normalizeDecodedPayloadForJson(result, this.#config);
            response.results.push({ hash, payload: decodedResult });
        });

        return response;
    }

    async getExtendedTxDetails(hash, confirmed) {
        const rawPayload = confirmed
            ? await this.getConfirmedTxInfo(hash)
            : await this.getUnconfirmedTxInfo(hash);

        if (!rawPayload) {
            return null;
        }

        const txDetails = normalizeDecodedPayloadForJson(rawPayload.decoded, this.#config);
        const confirmedLength = await this.#state.getTransactionConfirmedLength(hash);

        if (confirmedLength === null) {
            return {
                txDetails,
                confirmed_length: 0,
                fee: "0",
            };
        }

        return {
            txDetails,
            confirmed_length: confirmedLength,
            fee: this.handleGetFee().toString(),
        };
    }

    async handleAdminCreation() {
        if (!this.#config.enableWallet) {
            throw new Error("Can not initialize an admin - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (adminEntry) {
            throw new Error("Can not initialize an admin - admin already exists.");
        }
        if (!this.#wallet) {
            throw new Error(
                "Can not initialize an admin - wallet is not initialized."
            );
        }
        if (!this.#state.writingKey) {
            throw new Error(
                "Can not initialize an admin - writing key is not initialized."
            );
        }
        if (!b4a.equals(this.#state.writingKey, this.#config.bootstrap)) {
            throw new Error(
                "Can not initialize an admin - bootstrap is not equal to writing key."
            );
        }

        const txValidity = await tracCryptoApi.hash.blake3(this.#config.bootstrap);
        const addAdminMessage = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildCompleteAddAdminMessage(
                this.#wallet.address,
                this.#state.writingKey,
                txValidity,
            )
        const encodedPayload = safeEncodeApplyOperation(addAdminMessage);

        await this.#state.append(encodedPayload);
    }

    async handleAdminRecovery() {
        if (!this.#config.enableWallet) {
            throw new Error("Can not initialize an admin - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error(
                "Can not perform recovery - admin has been not initialized."
            );
        }
        if (!this.#wallet) {
            throw new Error("Can not perform recovery - wallet is not initialized.");
        }
        if (adminEntry.address !== this.#wallet.address) {
            throw new Error("Can not perform recovery - you are not the admin.");
        }
        if (b4a.equals(this.#state.writingKey, adminEntry.wk)) {
            throw new Error(
                "Can not perform recovery - writer key condition is not met."
            );
        }

        const txValidity = await this.#state.getCurrentTxv();
        const adminRecoveryMessage = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildPartialAdminRecoveryMessage(
                this.#wallet.address,
                this.#state.writingKey,
                txValidity,
                "json"
            )

        const success = await this.broadcastPartialTransaction(adminRecoveryMessage);

        if (!success) {
            throw new Error("Failed to broadcast transaction. Try again later.");
        }

        console.info(`Transaction hash: ${adminRecoveryMessage.rao.tx}`);
    }

    async handleWhitelistOperations() {
        if (!this.#config.enableWallet) {
            throw new Error("Cannot perform whitelisting - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!this.isAdmin(adminEntry)) {
            throw new Error('Cannot perform whitelisting - you are not the admin!.');
        }

        if (this.#whitelistRunning) throw new Error('Whitelist migration is already running.');
        this.#whitelistRunning = true;
        try {
            await this.#migrateWhitelist(adminEntry);
        } finally {
            this.#whitelistRunning = false;
        }
    }

    async #migrateWhitelist(adminEntry) {
        const addresses = await fileUtils.readAddressesFromWhitelistFile(WHITELIST_FILEPATH, address =>
            console.warn(`Skipping duplicate whitelist address ${address}.`)
        );
        const recorded = await fileUtils.getRecordedWhitelistAddresses(addresses);
        const pending = new Map();
        let migrationNumber;

        for (const address of addresses) {
            try {
                if (!isAddressValid(address, this.#config.addressPrefix)) throw new ValidationError('Invalid address format.');
                const previous = await migrationUtils.getPendingWhitelist(this.#state.base, address);
                if (previous) {
                    const status = await this.#checkWhitelistReceipt(address, previous, recorded);
                    if (status === 'pending') pending.set(address, previous);
                    if (status !== 'rejected') continue;
                }
                if (await this.#state.isAddressWhitelisted(address)) {
                    console.info(`Skipping ${address}, already whitelisted.`);
                    continue;
                }
                await migrationUtils.validateAddressFromIncomingFile(this.#state, this.#config, address, adminEntry);
                if (migrationNumber === undefined) {
                    migrationNumber = await fileUtils.getNextMigrationNumber(WHITELIST_MIGRATION_DIR);
                    await fileUtils.createWhitelistEntryFile([], migrationNumber, WHITELIST_MIGRATION_DIR);
                }

                const txv = await this.#state.getCurrentTxv();
                const message = await applyStateMessageFactory(this.#wallet, this.#config)
                    .buildCompleteAppendWhitelistMessage(this.#wallet.address, address, txv);
                const receipt = {
                    txHash: message.aco.tx.toString('hex'),
                    writerKey: this.#state.writingKey.toString('hex'),
                    migrationNumber
                };
                receipt.writerLength = await this.#state.appendWhitelist(safeEncodeApplyOperation(message), from =>
                    migrationUtils.setPendingWhitelist(this.#state.base, address, { ...receipt, from })
                );
                await sleep(WHITELIST_SLEEP_INTERVAL);
                if (await this.#checkWhitelistReceipt(address, receipt, recorded) === 'pending') {
                    pending.set(address, receipt);
                }
            } catch (error) {
                if (!(error instanceof ValidationError)) throw error;
                console.error(`Whitelist rejected for ${address}. ${error.message}`);
            }
        }

        // Share the final wait across all rows. A timeout cannot prove rejection.
        for (let attempt = 0; pending.size && attempt < WHITELIST_CONFIRMATION_ATTEMPTS; attempt++) {
            await sleep(WHITELIST_SLEEP_INTERVAL);
            for (const [address, receipt] of pending) {
                if (await this.#checkWhitelistReceipt(address, receipt, recorded) !== 'pending') pending.delete(address);
            }
        }
        for (const [address, receipt] of pending) {
            console.warn(`Whitelist pending for ${address} (${receipt.txHash}). Run /add_whitelist again to check confirmation.`);
        }
    }

    async #checkWhitelistReceipt(address, receipt, recorded) {
        const status = await this.#state.getWhitelistOutcome(receipt);
        if (status !== 'confirmed' && status !== 'rejected') return 'pending';
        if (status === 'confirmed') {
            if (!recorded.has(address)) {
                await fileUtils.appendWhitelistAddress(address, receipt.migrationNumber, WHITELIST_MIGRATION_DIR);
                recorded.add(address);
            }
            console.info(`Whitelist confirmed for ${address} (${receipt.txHash}).`);
        } else {
            console.error(`Whitelist rejected for ${address}. Signed writer entry has no transaction receipt (${receipt.txHash}).`);
        }
        await migrationUtils.setPendingWhitelist(this.#state.base, address, null);
        return status;
    }

    async requestWriterRole(toAdd) {
        if (!this.#config.enableWallet) {
            throw new Error("Cannot request writer role - wallet is not enabled");
        }

        const adminEntry = await this.#state.getAdminEntry();
        const nodeEntry = await this.#state.getNodeEntry(this.#wallet.address);
        const isAlreadyWriter = !!nodeEntry?.isWriter;

        if (toAdd) {
            if (isAlreadyWriter) {
                throw new Error(
                    "Cannot request writer role - state indicates you are already a writer"
                );
            }

            const isAllowedToRequestRole = await this.#isAllowedToRequestRole(
                adminEntry,
                nodeEntry
            );

            if (!isAllowedToRequestRole) {
                throw new Error(
                    "Cannot request writer role - node is not allowed to request this role"
                );
            }

            if (this.#state.isWritable()) {
                throw new Error(
                    "Cannot request writer role - internal state is already writable"
                );
            }

            const requiredBalance = bufferToBigInt(this.#state.getFee()) * 11n;
            const nodeBalance = bufferToBigInt(nodeEntry.balance);

            if (nodeBalance < requiredBalance) {
                throw new Error(`Cannot add writer role - insufficient balance. Required: ${bigIntToDecimalString(requiredBalance)}, Available: ${bigIntToDecimalString(nodeBalance)}`);
            }

            const txValidity = await this.#state.getCurrentTxv();

            const assembledMessage = await applyStateMessageFactory(this.#wallet, this.#config)
                .buildPartialAddWriterMessage(
                    this.#wallet.address,
                    this.#state.writingKey,
                    txValidity,
                    'json'
                )

            const success = await this.broadcastPartialTransaction(assembledMessage);

            if (!success) {
                throw new Error("Failed to broadcast transaction. Try again later.");
            }

            console.info(`Transaction hash: ${assembledMessage.rao.tx}`);
            return;
        }

        if (!isAlreadyWriter) {
            throw new Error("Cannot remove writer role - you are not a writer");
        }

        if (nodeEntry.isIndexer === true) {
            throw new Error("Cannot remove writer role - node is an indexer");
        }

        const requiredBalance = bufferToBigInt(this.#state.getFee());
        const nodeBalance = bufferToBigInt(nodeEntry.balance);

        if (nodeBalance < requiredBalance) {
            throw new Error(`Cannot remove writer role - insufficient balance. Required: ${bigIntToDecimalString(requiredBalance)}, Available: ${bigIntToDecimalString(nodeBalance)}`);
        }

        const txValidity = await this.#state.getCurrentTxv();
        const assembledMessage = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildPartialRemoveWriterMessage(
                this.#wallet.address,
                nodeEntry.wk,
                txValidity,
                "json"
            )

        const success = await this.broadcastPartialTransaction(assembledMessage);

        if (!success) {
            throw new Error("Failed to broadcast transaction. Try again later.");
        }

        console.info(`Transaction hash: ${assembledMessage.rao.tx}`);
    }

    async updateWriterToIndexerRole(addressToUpdate, toAdd) {
        if (!this.#config.enableWallet) {
            throw new Error(
                `Can not request indexer role for: ${addressToUpdate} - wallet is not enabled.`
            );
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error(
                `Can not request indexer role for: ${addressToUpdate} - admin entry has not been initialized.`
            );
        }

        if (!isAddressValid(addressToUpdate, this.#config.addressPrefix)) {
            throw new Error(
                `Can not request indexer role for: ${addressToUpdate} - invalid address.`
            );
        }

        if (!this.isAdmin(adminEntry) && !this.#state.isWritable()) {
            throw new Error(
                `Can not request indexer role for: ${addressToUpdate} - You are not an admin or writer.`
            );
        }
        const nodeEntry = await this.#state.getNodeEntry(addressToUpdate);
        if (!nodeEntry) {
            throw new Error(
                `Can not request indexer role for: ${addressToUpdate} - node entry has not been not initialized.`
            );
        }

        const indexerNodeEntry = await this.#state.getNodeEntry(addressToUpdate);
        const indexerListHasAddress = await this.#state.isWkInIndexersEntry(
            indexerNodeEntry.wk,
        );

        if (toAdd) {
            if (indexerListHasAddress) {
                throw new Error(
                    `Cannot update indexer role for: ${addressToUpdate} - address is already in indexers list.`
                );
            }

            const canAddIndexer =
                nodeEntry.isWhitelisted &&
                nodeEntry.isWriter &&
                !nodeEntry.isIndexer &&
                !indexerListHasAddress;

            if (!canAddIndexer) {
                throw new Error(
                    `Can not request indexer role for: ${addressToUpdate} - node is not whitelisted, not a writer or already an indexer.`
                );
            }
            const txValidity = await this.#state.getCurrentTxv();

            const assembledAddIndexerMessage = await applyStateMessageFactory(this.#wallet, this.#config)
                .buildCompleteAddIndexerMessage(
                    this.#wallet.address,
                    addressToUpdate,
                    txValidity,
                )

            const encodedPayload = safeEncodeApplyOperation(assembledAddIndexerMessage);

            await this.#state.append(encodedPayload);
        } else {
            const canRemoveIndexer =
                !toAdd && nodeEntry.isIndexer && indexerListHasAddress;

            if (!canRemoveIndexer) {
                throw new Error(
                    `Can not remove indexer role for: ${addressToUpdate} - node is not an indexer or address is not in indexers list.`
                );
            }
            const txValidity = await this.#state.getCurrentTxv();
            const assembledRemoveIndexerMessage = await applyStateMessageFactory(this.#wallet, this.#config)
                .buildCompleteRemoveIndexerMessage(
                    this.#wallet.address,
                    addressToUpdate,
                    txValidity,
                )
            const encodedPayload = safeEncodeApplyOperation(assembledRemoveIndexerMessage);

            await this.#state.append(encodedPayload);
        }
    }

    async banValidator(addressToBan) {
        if (!this.#config.enableWallet) {
            throw new Error(
                `Can not ban writer with address: ${addressToBan} - wallet is not enabled.`
            );
        }
        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error(
                `Can not ban writer with address: ${addressToBan} - admin entry has not been initialized.`
            );
        }

        if (!isAddressValid(addressToBan, this.#config.addressPrefix)) {
            throw new Error(
                `Can not ban writer with address:  ${addressToBan} - invalid address.`
            );
        }

        if (!this.isAdmin(adminEntry)) {
            throw new Error(
                `Can not ban writer with address: ${addressToBan} - You are not an admin.`
            );
        }

        const isWhitelisted = await this.#state.isAddressWhitelisted(addressToBan);
        const nodeEntry = await this.#state.getNodeEntry(addressToBan);

        if (!isWhitelisted || null === nodeEntry || nodeEntry.isIndexer === true) {
            throw new Error(
                `Can not ban writer with address: ${addressToBan} - node is not whitelisted or is an indexer.`
            );
        }
        const txValidity = await this.#state.getCurrentTxv();
        const assembledBanValidatorMessage = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildCompleteBanWriterMessage(
                this.#wallet.address,
                addressToBan,
                txValidity,
            )
        const encodedPayload = safeEncodeApplyOperation(assembledBanValidatorMessage)
        await this.#state.append(encodedPayload);
    }

    async deployBootstrap(externalBootstrap, channel) {
        if (!this.#config.enableWallet) {
            throw new Error(
                "Can not perform bootstrap deployment - wallet is not enabled."
            );
        }

        if (!this.#wallet) {
            throw new Error(
                "Can not perform bootstrap deployment - wallet is not initialized."
            );
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error(
                `Can not perform bootstrap deployment - admin entry has not been initialized.`
            );
        }

        if (!externalBootstrap) {
            throw new Error(
                `Can not perform bootstrap deployment - external bootstrap is not provided.`
            );
        }

        if (!channel) {
            throw new Error(
                `Can not perform bootstrap deployment - channel is not provided.`
            );
        }

        if (channel.length !== 64 || !isHexString(channel)) {
            throw new Error(`Can not perform bootstrap deployment - channel is not a hex: ${channel}`);
        }

        if (externalBootstrap.length !== BOOTSTRAP_HEXSTRING_LENGTH || !isHexString(externalBootstrap)) {
            throw new Error(
                `Can not perform bootstrap deployment - bootstrap is not a hex: ${externalBootstrap}`
            );
        }
        const isAlreadyDeployed = await this.#state.getRegisteredBootstrapEntry(externalBootstrap);
        if (isAlreadyDeployed !== null) {
            throw new Error(
                `Can not perform bootstrap deployment - bootstrap ${externalBootstrap} is already deployed.`
            );
        }

        if (externalBootstrap === this.#config.bootstrap.toString("hex")) {
            throw new Error(
                `Can not perform bootstrap deployment - bootstrap ${externalBootstrap} is equal to MSB bootstrap!`
            );
        }

        // Check if we have enough balance for the fee
        const senderEntry = await this.#state.getNodeEntry(this.#wallet.address);
        if (!senderEntry) {
            throw new Error("Sender account not found");
        }

        const fee = this.#state.getFee();
        const feeBigInt = bufferToBigInt(fee);
        const senderBalance = bufferToBigInt(senderEntry.balance);

        if (senderBalance < feeBigInt) {
            throw new Error(`Insufficient balance to cover deployment fee. Required: ${bigIntToDecimalString(feeBigInt)}, Available: ${bigIntToDecimalString(senderBalance)}`);
        }

        const txValidity = await this.#state.getCurrentTxv();

        const payload = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildPartialBootstrapDeploymentMessage(
                this.#wallet.address,
                externalBootstrap,
                channel,
                txValidity,
                "json"
            )

        const success = await this.broadcastPartialTransaction(payload);

        if (!success) {
            throw new Error("Failed to broadcast transaction. Try again later.");
        }

        console.info(`Transaction hash: ${payload.bdo.tx}`);
        console.log(`Bootstrap ${externalBootstrap} deployment requested on channel ${channel}`);
        console.log('Bootstrap Deployment Fee Details:');
        console.log(`Fee: ${bigIntToDecimalString(feeBigInt)}`);
        console.log(`Expected Balance After Deployment: ${bigIntToDecimalString(senderBalance - feeBigInt)}`);

    }

    async prepareTransferOperation(recipientAddress, amount) {
        if (!this.#config.enableWallet) {
            throw new Error(
                "Can not perform transfer - wallet is not enabled."
            );
        }

        if (!this.#wallet) {
            throw new Error(
                "Can not perform transfer - wallet is not initialized."
            );
        }

        if (!isAddressValid(recipientAddress, this.#config.addressPrefix)) {
            throw new Error("Invalid recipient address");
        }

        const amountBigInt = decimalStringToBigInt(amount);

        const MAX_AMOUNT = BigInt('0xffffffffffffffffffffffffffffffff');
        if (amountBigInt > MAX_AMOUNT) {
            throw new Error("Transfer amount exceeds maximum allowed value");
        }

        const amountBuffer = bigIntTo16ByteBuffer(amountBigInt);

        if (bufferToBigInt(amountBuffer) !== amountBigInt) {
            throw new Error(`conversion error for amount: ${amount}`);
        }

        const senderEntry = await this.#state.getNodeEntry(this.#wallet.address);
        if (!senderEntry) {
            throw new Error("Sender account not found");
        }

        const fee = this.#state.getFee();
        const feeBigInt = bufferToBigInt(fee);
        const senderBalance = bufferToBigInt(senderEntry.balance);
        const isSelfTransfer = recipientAddress === this.#wallet.address;
        const totalDeductedAmount = isSelfTransfer ? feeBigInt : amountBigInt + feeBigInt;

        if (!(senderBalance >= totalDeductedAmount)) {
            throw new Error("Insufficient balance for transfer + fee");
        }

        const txValidity = await this.#state.getCurrentTxv();
        const payload = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildPartialTransferOperationMessage(
                this.#wallet.address,
                recipientAddress,
                amountBuffer,
                txValidity,
                "json"
            )

        const expectedNewBalance = senderBalance - totalDeductedAmount;
        return {
            payload,
            amountBigInt,
            feeBigInt,
            senderBalance,
            totalDeductedAmount,
            expectedNewBalance,
            isSelfTransfer
        };
    }

    async submitPreparedTransferOperation(preparedTransfer) {
        const success = await this.broadcastPartialTransaction(preparedTransfer.payload);
        if (!success) {
            throw new Error("Failed to broadcast transfer transaction after multiple attempts.");
        } else {
            console.log(`Transfer transaction broadcasted successfully. Tx hash: ${preparedTransfer.payload.tro.tx}`);
        }

        return preparedTransfer.payload.tro.tx;
    }

    async balanceMigrationOperation() {
        const isInitDisabled = await this.#state.isInitalizationDisabled()

        if (isInitDisabled) {
            throw new Error("Can not initialize balance - balance initialization is disabled.");
        }

        if (!this.#config.enableWallet) {
            throw new Error("Can not initialize an admin - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error("Can not initialize an admin - admin does not exist.");
        }

        if (!this.isAdmin(adminEntry)) {
            throw new Error('Cannot perform balance migration - you are not the admin!.');
        }

        if (!this.#wallet) {
            throw new Error("Can not initialize an admin - wallet is not initialized.");
        }

        if (!this.#state.writingKey) {
            throw new Error("Can not initialize an admin - writing key is not initialized.");
        }

        if (!b4a.equals(this.#state.writingKey, this.#config.bootstrap)) {
            throw new Error("Can not initialize an admin - bootstrap is not equal to writing key.");
        }

        const { addressBalancePair, totalBalance, totalAddresses, addresses } = await fileUtils.readBalanceMigrationFile();

        for (let i = 0; i < addresses.length; i++) {
            await migrationUtils.validateAddressFromIncomingFile(this.#state, this.#config, addresses[i].address, adminEntry);
        }

        await fileUtils.validateBalanceMigrationData(addresses);
        const migrationNumber = await fileUtils.getNextMigrationNumber();
        await fileUtils.createMigrationEntryFile(addressBalancePair, migrationNumber);

        const txValidity = await this.#state.getCurrentTxv();

        let messages = [];

        for (const [recipientAddress, amountBuffer] of addressBalancePair) {
            const payload = await applyStateMessageFactory(this.#wallet, this.#config).buildCompleteBalanceInitializationMessage(
                this.#wallet.address,
                recipientAddress,
                amountBuffer,
                txValidity,
            )
            messages.push(safeEncodeApplyOperation(payload));
        }

        console.log(`Total balance to migrate: ${bigIntToDecimalString(totalBalance)} across ${totalAddresses} addresses.`);

        if (messages.length === 0) {
            throw new Error("No balance migration messages to process.");
        }

        console.log("Starting BRC20 $TRAC TO $TNK native migration...");
        for (let i = 0; i < messages.length; i++) {
            const message = messages[i];
            console.log(`Processing message ${i + 1} of ${messages.length}...`);
            await this.#state.append(message);
            await sleep(BALANCE_MIGRATION_SLEEP_INTERVAL);

        }

        await sleep(5000);
        let allBalancesMigrated = true;

        console.log("Verifying migrated balances for unsigned length...");
        for (let i = 0; i < addresses.length; i++) {
            const entry = await this.#state.getNodeEntryUnsigned(addresses[i].address);
            const expectedBalance = addresses[i].parsedBalance;
            const amountBigInt = bufferToBigInt(entry.balance);
            if (amountBigInt !== expectedBalance) {
                allBalancesMigrated = false
                console.log(`Balance of ${addresses[i].address} failed to migrate. Expected: ${expectedBalance}, Found: ${amountBigInt} for unsigned length`);
            }
        }

        console.log("Verifying migrated balances for signed length...");
        for (let i = 0; i < addresses.length; i++) {
            const entry = await this.#state.getNodeEntry(addresses[i].address);
            const expectedBalance = addresses[i].parsedBalance;
            const amountBigInt = bufferToBigInt(entry.balance);
            if (amountBigInt !== expectedBalance) {
                allBalancesMigrated = false
                console.log(`Balance of ${addresses[i].address} failed to migrate. Expected: ${expectedBalance}, Found: ${amountBigInt} for signed length`);
            }
        }

        console.log("Balance migration successful: ", allBalancesMigrated);
        console.log(`${bigIntToDecimalString(totalBalance)} $TNK have been migrated across ${totalAddresses} addresses.`);
    }

    async disableInitialization() {
        if (!this.#config.enableWallet) {
            throw new Error("Can not initialize an admin - wallet is not enabled.");
        }
        const isInitDisabled = await this.#state.isInitalizationDisabled();
        if (isInitDisabled) {
            throw new Error("Can not disable initialization - it is already disabled.");
        }
        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error("Can not initialize an admin - admin does not exist.");
        }

        if (!this.isAdmin(adminEntry)) {
            throw new Error('Cannot perform whitelisting - you are not the admin!.');
        }
        if (!this.#wallet) {
            throw new Error("Can not initialize an admin - wallet is not initialized.");
        }
        if (!this.#state.writingKey) {
            throw new Error("Can not initialize an admin - writing key is not initialized.");
        }
        const txValidity = await this.#state.getCurrentTxv();


        const payload = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildCompleteDisableInitializationMessage(
                this.#wallet.address,
                this.#state.writingKey,
                txValidity,
            )
        console.log('Disabling initialization...');
        const encodedPayload = safeEncodeApplyOperation(payload);
        await this.#state.append(encodedPayload);
    }

    async handleEpochGenesisInitialization(consensusConfig) {
        if (!this.#config.enableWallet) {
            throw new Error("Can not initialize genesis epoch - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error(
                "Can not initialize genesis epoch - admin has not been initialized."
            );
        }
        if (!this.#wallet) {
            throw new Error("Can not initialize genesis epoch - wallet is not initialized.");
        }
        if (!this.isAdmin(adminEntry)) {
            throw new Error("Can not initialize genesis epoch - you are not the admin.");
        }

        const existingConsensusConfig = await this.#state.getSignedConsensusConfig();
        if (existingConsensusConfig) {
            throw new Error("Can not initialize genesis epoch - consensus config already exists.");
        }

        const encodedConsensusConfig = this.#validateAndEncodeConsensusConfig(consensusConfig);

        const txValidity = await this.#state.getCurrentTxv();
        const payload = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildCompleteSetGenesisEpochMessage(
                this.#wallet.address,
                txValidity,
                encodedConsensusConfig,
            )
        const encodedPayload = encodeApplyOperation(payload);
        await this.#state.append(encodedPayload);
    }

    async handleSetConsensusConfig(consensusConfig) {
        if (!this.#config.enableWallet) {
            throw new Error("Can not set consensus config - wallet is not enabled.");
        }

        const adminEntry = await this.#state.getAdminEntry();

        if (!adminEntry) {
            throw new Error("Can not set consensus config - admin has not been initialized.");
        }
        if (!this.#wallet) {
            throw new Error("Can not set consensus config - wallet is not initialized.");
        }
        if (!this.isAdmin(adminEntry)) {
            throw new Error("Can not set consensus config - you are not the admin.");
        }

        const encodedConsensusConfig = this.#validateAndEncodeConsensusConfig(consensusConfig);

        const txValidity = await this.#state.getCurrentTxv();
        const payload = await applyStateMessageFactory(this.#wallet, this.#config)
            .buildCompleteSetConsensusConfigMessage(
                this.#wallet.address,
                txValidity,
                encodedConsensusConfig
            );
        const encodedPayload = encodeApplyOperation(payload);
        await this.#state.append(encodedPayload);
    }

    #validateAndEncodeConsensusConfig(consensusConfig) {
        if (!this.#hasExactKeys(consensusConfig, ["schemaVersion", "configData"])) {
            throw new Error(
                "Consensus config must contain only schemaVersion and configData."
            );
        }

        const { schemaVersion, configData } = consensusConfig;
        if (
            !Number.isInteger(schemaVersion) ||
            schemaVersion <= 0 ||
            schemaVersion > 0xFF
        ) {
            throw new Error(
                "Consensus config schemaVersion must be an integer from 1 to 255."
            );
        }

        let encodedConfigData;
        switch (schemaVersion) {
            case ConsensusVersion.VDF_V1:
                encodedConfigData = this.#encodeVdfV1ConfigData(configData);
                break;
            default:
                throw new Error(
                    `Unsupported consensus config schema version: ${schemaVersion}.`
                );
        }

        return encodeConsensusConfig({
            sv: uint8ToBuffer(schemaVersion),
            cd: encodedConfigData
        });
    }

    // TODO: REFACTOR - In the future, this function should be extracted into another module.
    #encodeVdfV1ConfigData(configData) {
        if (!this.#hasExactKeys(configData, ["difficulty", "discriminantBitSize"])) {
            throw new Error(
                "Consensus config schema version 1 configData must contain only difficulty and discriminantBitSize."
            );
        }

        if (
            !Number.isInteger(configData.difficulty) ||
            configData.difficulty <= 0 ||
            configData.difficulty > MAX_VDF_DIFFICULTY
        ) {
            throw new Error(
                "VDF difficulty must be a positive unsigned 32-bit integer."
            );
        }

        if (
            !Number.isInteger(configData.discriminantBitSize) ||
            !Object.hasOwn(VDF_PROOF_BYTE_LENGTHS, configData.discriminantBitSize)
        ) {
            throw new Error(
                "VDF discriminant bit size must be one of: 1024, 2048, 4096."
            );
        }

        return encodeVdfConfig({
            difficulty: uint32ToBuffer(configData.difficulty),
            discriminantBitSize: uint16ToBuffer(configData.discriminantBitSize)
        });
    }

    #hasExactKeys(value, expectedKeys) {
        return (
            _.isPlainObject(value) &&
            Object.keys(value).length === expectedKeys.length &&
            expectedKeys.every(key => Object.hasOwn(value, key))
        );
    }

    async getCurrentEpoch(confirmed = true) {
        const epoch = confirmed
            ? await this.#state.getCurrentEpoch()
            : await this.#state.getCurrentEpochUnsigned();
        return epoch === null ? null : epoch.toString();
    }

    async getConsensusConfig(confirmed = true) {
        return confirmed
            ? this.#state.getSignedConsensusConfig()
            : this.#state.getUnsignedConsensusConfig();
    }
}

export default MainSettlementBus;
