import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';

import {applyStateMessageFactory} from '../../../../../src/messages/state/applyStateMessageFactory.js';
import {
    safeDecodeApplyOperation,
    safeEncodeApplyOperation,
} from '../../../../../src/codecs/apply/applyOperationCodec.js';
import addressUtils from '../../../../../src/core/state/utils/address.js';
import nodeEntryUtils from '../../../../../src/core/state/utils/nodeEntry.js';
import * as escrowEntryUtils from '../../../../../src/core/state/utils/escrowEntry.js';
import {$TNK} from '../../../../../src/core/state/utils/balance.js';
import {EntryType} from '../../../../../src/utils/constants.js';
import {uint64ToBuffer} from '../../../../../src/utils/buffer.js';
import {deriveTxv, eventFlush} from '../../../../helpers/autobaseTestHelpers.js';
import {config} from '../../../../helpers/config.js';
import {createHtlcLockTransactionHash} from '../../../../helpers/htlcLock.js';
import {
    initializeBalances,
    setupAdminNetwork,
} from '../common/commonScenarioHelper.js';
import {
    applyWithEntryOverrides,
    appendAndUpdate,
    buildSetGenesisEpochPayload,
} from '../setGenesisEpoch/setGenesisEpochScenarioHelpers.js';

export const DEFAULT_PRINCIPAL = $TNK(2n);
export const DEFAULT_SURCHARGE = $TNK(1n);
export const DEFAULT_REFUND_EPOCH = uint64ToBuffer(10n);
export const DEFAULT_PREIMAGE = b4a.alloc(32, 0x31);
export const DEFAULT_METADATA = b4a.from([0x00, 0x80, 0xff]);

export async function setupHtlcLockScenario(
    t,
    {initializeEpoch = true, makerBalance = $TNK(10n), nodes = 3} = {}
) {
    const context = await setupAdminNetwork(t, {nodes});
    const validatorPeer = context.adminBootstrap;
    const makerPeer = context.peers[1];
    const claimantPeer = context.peers[2];

    if (initializeEpoch) {
        await appendAndUpdate(
            validatorPeer.base,
            await buildSetGenesisEpochPayload(context)
        );
    }

    await initializeBalances(context, [[makerPeer.wallet.address, makerBalance]]);
    await context.sync();

    context.htlcLockScenario = {validatorPeer, makerPeer, claimantPeer};
    return context;
}

export async function buildHtlcLockPayload(
    context,
    options = {}
) {
    const {
        amount = DEFAULT_PRINCIPAL,
        feeAmount = DEFAULT_SURCHARGE,
        feeRecipient = context.htlcLockScenario.claimantPeer.wallet.address,
        refundAddress = context.htlcLockScenario.makerPeer.wallet.address,
        hashLock = tracCryptoApi.hash.sha256(DEFAULT_PREIMAGE),
        refundEpoch = DEFAULT_REFUND_EPOCH,
        nonce,
        cosignerPeer = null,
        cosignerPeers = cosignerPeer ? [cosignerPeer] : [],
        txValidity: suppliedTxValidity = null,
        signingValidatorPeer = context.htlcLockScenario.validatorPeer,
    } = options;
    const metadata = Object.hasOwn(options, 'metadata') ? options.metadata : DEFAULT_METADATA;
    const {makerPeer, claimantPeer} = context.htlcLockScenario;
    const validatorPeer = signingValidatorPeer;
    const txValidity = suppliedTxValidity ?? await deriveTxv(validatorPeer.base);
    const signerSet = [makerPeer.wallet.publicKey];
    const lock = {
        claimAddress: claimantPeer.wallet.address,
        refundAddress,
        amount,
        feeAmount,
        feeRecipient,
        hashLock,
        refundEpoch,
        metadata,
        signerSet,
        threshold: 1,
        ...(nonce && {nonce}),
    };

    if (cosignerPeers.length > 0) {
        const orderedCosigners = [...cosignerPeers].sort((left, right) =>
            b4a.compare(left.wallet.publicKey, right.wallet.publicKey));
        const effectiveNonce = nonce ?? b4a.alloc(32, 0x51);
        lock.nonce = effectiveNonce;
        lock.signerSet = [makerPeer.wallet.publicKey, ...orderedCosigners.map(peer => peer.wallet.publicKey)];
        lock.threshold = lock.signerSet.length;

        const wireTerms = {
            txv: txValidity,
            ca: addressUtils.addressToBuffer(claimantPeer.wallet.address, config.addressPrefix),
            ra: addressUtils.addressToBuffer(refundAddress, config.addressPrefix),
            am: amount,
            fa: feeAmount,
            ...(feeRecipient && {
                fr: addressUtils.addressToBuffer(feeRecipient, config.addressPrefix),
            }),
            hl: hashLock,
            re: refundEpoch,
            ...(metadata !== undefined && {md: metadata}),
            ss: lock.signerSet,
            th: b4a.from([lock.threshold]),
            in: effectiveNonce,
        };
        const tx = await createHtlcLockTransactionHash(
            config.networkId,
            addressUtils.addressToBuffer(makerPeer.wallet.address, config.addressPrefix),
            wireTerms
        );
        lock.cosignerSignatures = orderedCosigners.map(peer => peer.wallet.sign(tx));
    }

    const partial = await applyStateMessageFactory(makerPeer.wallet, config)
        .buildPartialHtlcLockOperationMessage(
            makerPeer.wallet.address,
            txValidity,
            lock
        );
    const complete = await applyStateMessageFactory(validatorPeer.wallet, config)
        .buildCompleteHtlcLockOperationMessage(partial.address, partial.hlo);
    return safeEncodeApplyOperation(complete);
}

export async function appendHtlcLock(context, payload) {
    const {validatorPeer} = context.htlcLockScenario;
    await validatorPeer.base.append(payload);
    await validatorPeer.base.update();
    await eventFlush();
}

// These tests move the epoch pointer without computing a chain of VDF proofs.
// Supply distinct fixture hashes for each simulated epoch and keep the real H(0).
export function fixtureEpochHash(encodedEpoch) {
    return tracCryptoApi.hash.sha256(encodedEpoch);
}

export function epochOverrides(encodedEpoch) {
    const epoch = encodedEpoch.readBigUInt64BE(0);
    const overrides = new Map([[EntryType.EPOCH_CURRENT, encodedEpoch]]);
    if (epoch > 0n) overrides.set(EntryType.EPOCH + epoch, fixtureEpochHash(encodedEpoch));
    if (epoch > 1n) overrides.set(EntryType.EPOCH + (epoch - 1n), fixtureEpochHash(uint64ToBuffer(epoch - 1n)));
    return overrides;
}

export async function appendHtlcLockAtCurrentEpoch(context, payload, currentEpoch) {
    await applyWithEntryOverrides(
        context,
        payload,
        epochOverrides(uint64ToBuffer(currentEpoch))
    );
}

export async function appendHtlcLockBatch(context, payloads) {
    const {validatorPeer} = context.htlcLockScenario;
    await validatorPeer.base.append(payloads);
    await validatorPeer.base.update();
    await eventFlush();
}

export async function readNodeEntry(base, address) {
    const entry = await base.view.get(address);
    return entry ? nodeEntryUtils.decode(entry.value) : null;
}

export async function readLockState(base, payload) {
    const operation = safeDecodeApplyOperation(payload);
    const lockIdHex = operation?.hlo?.tx?.toString('hex');
    if (!lockIdHex) return {escrow: null, operation: null};

    const [escrowRecord, operationRecord] = await Promise.all([
        base.view.get(EntryType.HTLC_ESCROW + lockIdHex),
        base.view.get(lockIdHex),
    ]);
    return {
        escrow: escrowRecord
            ? escrowEntryUtils.decode(escrowRecord.value, config.addressPrefix)
            : null,
        escrowRecord,
        operation: operationRecord,
    };
}

export function decodeHtlcLockPayload(payload) {
    return safeDecodeApplyOperation(payload);
}
