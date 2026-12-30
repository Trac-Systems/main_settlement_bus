import test from 'brittle';
import b4a from 'b4a';
import {WalletProvider} from 'trac-wallet';
import tracCryptoApi from 'trac-crypto-api';
import {solveWesolowski} from '@tracsystems/trac-vdf';
import {VDFVerifier} from '../../../../../../src/core/consensus/services/VDFVerifier.js';

import ConsensusMessageBuilder from '../../../../../../src/messages/consensus/v1/ConsensusMessageBuilder.js';
import V1EpochProofProposalRequest from '../../../../../../src/core/network/protocols/consensus/v1/validators/V1EpochProofProposalRequest.js';
import {V1ConsensusProtocolError} from '../../../../../../src/core/network/protocols/consensus/v1/V1ConsensusProtocolError.js';
import {addressToBuffer} from '../../../../../../src/core/state/utils/address.js';
import {
    createGenesisEpochProof
} from '../../../../../../src/core/state/utils/epochProof.js';
import {encodeConsensusConfig} from '../../../../../../src/codecs/apply/applyOperationCodec.js';
import { encodeVdfConfig } from '../../../../../../src/codecs/consensus/v1/vdfConfigCodec.js';
import {
    createMessage,
    uint8ToBuffer,
    uint16ToBuffer,
    uint64ToBuffer,
    uint32ToBuffer
} from '../../../../../../src/utils/buffer.js';
import {
    ConsensusOperationType,
    ConsensusVersion,
    ConsensusResultCode,
    VDF_PROOF_BYTE_LENGTHS
} from '../../../../../../src/utils/constants.js';
import {config} from '../../../../../helpers/config.js';
import {keepBareAliveForVdf, loadIsolatedVdf} from '../../../../../helpers/vdf.js';
import {testKeyPair1, testKeyPair2} from '../../../../../fixtures/apply.fixtures.js';

const TEST_VDF_PARAMS = Object.freeze({
    vdfDifficulty: 1,
    vdfDiscriminantSize: 2048
});
const vdfProofCache = new Map();
const defaultPreviousEpochRecordHash = b4a.alloc(32, 1);

function createState({
    currentEpoch = 0n,
    currentEpochHash = defaultPreviousEpochRecordHash,
    vdfDifficulty = TEST_VDF_PARAMS.vdfDifficulty,
    vdfDiscriminantSize = TEST_VDF_PARAMS.vdfDiscriminantSize,
    schemaVersion = ConsensusVersion.VDF_V1,
    isIndexer = true,
    localIsIndexer = true
} = {}) {
    const verifier = new VDFVerifier();
    return {
        async getEpochProofProposalContext() {
            return {
                currentEpoch: await this.requireCurrentEpoch(),
                currentEpochHash: await this.requireEpoch(currentEpoch),
                consensusConfig: await this.requireSignedConsensusConfig(),
                members: [{ publicKey: testKeyPair1.publicKey }]
            };
        },
        verifyProposalVdf: (...args) => verifier.verify(...args),
        requireCurrentEpoch: async () => currentEpoch,
        requireEpoch: async () => currentEpochHash,
        requireSignedConsensusConfig: async () => ({
            schemaVersion,
            configData: {
                difficulty: vdfDifficulty,
                discriminantBitSize: vdfDiscriminantSize
            }
        }),
        isIndexerAddress: async () => isIndexer,
        isIndexer: () => localIsIndexer
    };
}

async function createWallet(keyPair = testKeyPair1) {
    return await new WalletProvider(config).fromSecretKey(keyPair.secretKey);
}

async function buildGenesisEpochHash(wallet, vdfParams = TEST_VDF_PARAMS) {
    const vdfParamsEntry = encodeVdfConfig({
        difficulty: uint32ToBuffer(vdfParams.vdfDifficulty),
        discriminantBitSize: uint16ToBuffer(vdfParams.vdfDiscriminantSize)
    });
    const encodedConsensusConfig = encodeConsensusConfig({
        sv: uint8ToBuffer(1),
        cd: vdfParamsEntry
    });
    const genesisEpoch = await createGenesisEpochProof(
        wallet.address,
        encodedConsensusConfig,
        config
    );

    return await tracCryptoApi.hash.blake3(genesisEpoch);
}

async function buildVdfProof(challengeData, vdfParams = TEST_VDF_PARAMS) {
    const cacheKey = [
        vdfParams.vdfDifficulty,
        vdfParams.vdfDiscriminantSize,
        b4a.toString(challengeData, 'hex')
    ].join(':');

    if (!vdfProofCache.has(cacheKey)) {
        vdfProofCache.set(cacheKey, await solveWesolowski(
            challengeData,
            vdfParams.vdfDifficulty,
            vdfParams.vdfDiscriminantSize
        ));
    }

    return b4a.from(vdfProofCache.get(cacheKey));
}

async function buildProofProposalPayload(wallet, {
    epoch = 1,
    previousEpochRecordHash = defaultPreviousEpochRecordHash,
    vdfParams = TEST_VDF_PARAMS
} = {}) {
    const builder = new ConsensusMessageBuilder(wallet, config);
    const networkId = uint16ToBuffer(config.networkId);
    const epochBuffer = uint64ToBuffer(epoch);
    const proposer = addressToBuffer(wallet.address, config.addressPrefix);
    const difficulty = uint32ToBuffer(vdfParams.vdfDifficulty);
    const discriminantBitSize = uint16ToBuffer(vdfParams.vdfDiscriminantSize);
    const challengeData = createMessage(
        networkId,
        epochBuffer,
        previousEpochRecordHash,
        proposer,
        difficulty,
        discriminantBitSize
    );
    const vdfProof = await buildVdfProof(challengeData, vdfParams);

    await builder
        .setType(ConsensusOperationType.PROOF_PROPOSAL)
        .setSessionId('session')
        .setTimestamp()
        .setNetworkId(config.networkId)
        .setEpoch(epoch)
        .setPreviousEpochRecordHash(previousEpochRecordHash)
        .setProposer(wallet.address)
        .setDifficulty(difficulty)
        .setDiscriminantBitSize(discriminantBitSize)
        .setProof(vdfProof)
        .buildPayload();

    return builder.getResult();
}

async function assertProtocolError(t, action, resultCode, messageIncludes) {
    let error;
    try {
        await action();
    } catch (err) {
        error = err;
    }

    t.ok(error instanceof V1ConsensusProtocolError, 'expected a consensus protocol error');
    if (!error) return;
    t.is(error.resultCode, resultCode);
    if (messageIncludes) {
        t.ok(error.message.includes(messageIncludes));
    }
    return error;
}

test('V1EpochProofProposalRequest validates proof proposal signature', async t => {
    keepBareAliveForVdf(t);

    const wallet = await createWallet();
    const genesisEpochHash = await buildGenesisEpochHash(wallet);
    const state = createState({
        currentEpoch: 0n,
        currentEpochHash: genesisEpochHash
    });
    const requireCurrentEpoch = state.requireCurrentEpoch;
    const requireSignedConsensusConfig = state.requireSignedConsensusConfig;
    let currentEpochReads = 0;
    let vdfParamsReads = 0;
    state.requireCurrentEpoch = async () => {
        currentEpochReads++;
        return await requireCurrentEpoch();
    };
    state.requireSignedConsensusConfig = async () => {
        vdfParamsReads++;
        return await requireSignedConsensusConfig();
    };
    const validator = new V1EpochProofProposalRequest(config, state);
    const payload = await buildProofProposalPayload(wallet, {
        epoch: 1,
        previousEpochRecordHash: genesisEpochHash
    });

    t.is(
        payload.proof_proposal.proof.length,
        VDF_PROOF_BYTE_LENGTHS[TEST_VDF_PARAMS.vdfDiscriminantSize]
    );
    await validator.validate(payload, {remotePublicKey: wallet.publicKey});

    t.is(currentEpochReads, 2, 'rejects a stale epoch after waiting for the verifier');
    t.is(vdfParamsReads, 2, 'checks signed config before and after asynchronous validation');
    t.pass();
});

test('V1EpochProofProposalRequest rejects proposer that is not an indexer', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState({isIndexer: false}));
    const payload = await buildProofProposalPayload(wallet);

    await assertProtocolError(
        t,
        async () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.INDEXER_ROLE_INVALID,
        'Incoming address is not an indexer.'
    );
});

test('V1EpochProofProposalRequest rejects when the local node is not an indexer', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState({localIsIndexer: false}));
    const payload = await buildProofProposalPayload(wallet);

    await assertProtocolError(
        t,
        async () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.INDEXER_ROLE_INVALID,
        'Local node is not an indexer and cannot approve proposals.'
    );
});

test('V1EpochProofProposalRequest rejects consensus config mismatch', async t => {
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    const mismatchedConfigs = [
        {vdfDifficulty: TEST_VDF_PARAMS.vdfDifficulty + 1},
        {vdfDiscriminantSize: 1024}
    ];

    for (const stateConfigOverride of mismatchedConfigs) {
        const validator = new V1EpochProofProposalRequest(
            config,
            createState(stateConfigOverride)
        );

        await assertProtocolError(
            t,
            async () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
            ConsensusResultCode.CONSENSUS_CONFIG_MISMATCH,
            'Proof proposal does not match the current consensus configuration.'
        );
    }
});

test('V1EpochProofProposalRequest rejects VDF after the active consensus version changes', async t => {
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    for (const schemaVersion of [2, 255]) {
        const validator = new V1EpochProofProposalRequest(config, createState({ schemaVersion }));
        await assertProtocolError(
            t,
            () => validator.validate(payload, { remotePublicKey: wallet.publicKey }),
            ConsensusResultCode.CONSENSUS_CONFIG_MISMATCH,
            'VDF V1 is not the active consensus.'
        );
    }
});

test('V1EpochProofProposalRequest rejects a config change during asynchronous validation', async t => {
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    for (const update of [{ schemaVersion: 2 }, { vdfDifficulty: TEST_VDF_PARAMS.vdfDifficulty + 1 }]) {
        const state = createState();
        const initialConfig = await state.requireSignedConsensusConfig();
        const updatedConfig = await createState(update).requireSignedConsensusConfig();
        let reads = 0;
        state.requireSignedConsensusConfig = async () => ++reads === 1 ? initialConfig : updatedConfig;
        const validator = new V1EpochProofProposalRequest(config, state);
        await assertProtocolError(
            t,
            () => validator.validate(payload, { remotePublicKey: wallet.publicKey }),
            ConsensusResultCode.CONSENSUS_CONFIG_MISMATCH
        );
        t.is(reads, 2, 'the final signed config check rejects a now-stale proof');
    }
});

test('V1EpochProofProposalRequest checks the signed parent and proposer after verifying the proof once', async t => {
    keepBareAliveForVdf(t);
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    for (const [update, expectedError] of [
        [{ currentEpochHash: b4a.alloc(32, 2) }, ConsensusResultCode.PREVIOUS_EPOCH_RECORD_HASH_INVALID],
        [{ members: [{ publicKey: testKeyPair2.publicKey }] }, ConsensusResultCode.INDEXER_ROLE_INVALID]
    ]) {
        const state = createState();
        const checkpoint = await state.getEpochProofProposalContext();
        let verifications = 0;
        state.verifyProposalVdf = async () => { verifications++; return true; };
        state.getEpochProofProposalContext = async () => ({ ...checkpoint, ...update });
        const validator = new V1EpochProofProposalRequest(config, state);
        await assertProtocolError(t, () => validator.validate(payload, { remotePublicKey: wallet.publicKey }), expectedError);
        t.is(verifications, 1);
    }
});

test('V1EpochProofProposalRequest builds challenge data from the six proposal fields', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);
    const proofProposal = payload.proof_proposal;
    const challengeData = validator.buildProofProposalChallengeData(proofProposal);
    const expectedChallengeData = createMessage(
        proofProposal.network_id,
        proofProposal.epoch,
        proofProposal.previous_epoch_record_hash,
        proofProposal.proposer,
        proofProposal.difficulty,
        proofProposal.discriminant_bit_size
    );
    const signatureMessage = createMessage(expectedChallengeData, proofProposal.proof);

    t.ok(b4a.equals(challengeData, expectedChallengeData));
    t.not(b4a.equals(challengeData, signatureMessage));
});

test('V1EpochProofProposalRequest rejects invalid proof proposal signature', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);
    const fakePayload = {
        ...payload,
        proof_proposal: {
            ...payload.proof_proposal,
            signature: b4a.alloc(64, 9)
        }
    };

    await assertProtocolError(
        t,
        async () => validator.validate(fakePayload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.PROPOSAL_SIGNATURE_INVALID,
        'signature verification failed'
    );
});

test('V1EpochProofProposalRequest rejects invalid VDF proof', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);
    const fakeProofProposal = {
        ...payload.proof_proposal,
        proof: b4a.alloc(VDF_PROOF_BYTE_LENGTHS[2048], 4)
    };
    const challengeData = validator.buildProofProposalChallengeData(fakeProofProposal);
    const signatureMessage = createMessage(challengeData, fakeProofProposal.proof);
    const signatureHash = await tracCryptoApi.hash.blake3(signatureMessage);
    fakeProofProposal.signature = wallet.sign(signatureHash);

    const fakePayload = {
        ...payload,
        proof_proposal: fakeProofProposal
    };

    await assertProtocolError(
        t,
        async () => validator.validate(fakePayload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.VDF_PROOF_INVALID,
        'VDF proof is invalid'
    );
});

test('V1EpochProofProposalRequest checks the signed epoch again after verification', async t => {
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    const state = createState();
    state.verifyProposalVdf = async () => {
        state.requireCurrentEpoch = async () => 1n;
        return true;
    };
    const validator = new V1EpochProofProposalRequest(config, state);
    await assertProtocolError(t, () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.EPOCH_INVALID);
});

test('V1EpochProofProposalRequest checks both indexer roles again after verification', async t => {
    keepBareAliveForVdf(t);
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    for (const role of ['isIndexerAddress', 'isIndexer']) {
        const state = createState();
        state.verifyProposalVdf = async () => {
            state[role] = () => false;
            return true;
        };
        const validator = new V1EpochProofProposalRequest(config, state);
        await assertProtocolError(t, () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
            ConsensusResultCode.INDEXER_ROLE_INVALID);
    }
});

test('V1EpochProofProposalRequest can verify the same proposal after a local verifier failure', async t => {
    keepBareAliveForVdf(t);
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    const state = createState();
    const verify = state.verifyProposalVdf;
    const validator = new V1EpochProofProposalRequest(config, state);
    const validate = () => validator.validate(payload, {remotePublicKey: wallet.publicKey});
    state.verifyProposalVdf = async () => { throw new Error('VDF verification queue full'); };
    await assertProtocolError(t, validate, ConsensusResultCode.UNEXPECTED_ERROR);
    state.verifyProposalVdf = verify;
    t.is(await validate(), true, 'the validator can approve the same proposal without a restart');
});

test('V1EpochProofProposalRequest treats a missing verifier result as a local error', async t => {
    const wallet = await createWallet();
    const payload = await buildProofProposalPayload(wallet);
    const state = createState();
    const validator = new V1EpochProofProposalRequest(config, state);
    for (const result of [null, undefined, 'true', 'false', 0]) {
        state.verifyProposalVdf = async () => result;
        await assertProtocolError(t, () => validator.validate(payload, {remotePublicKey: wallet.publicKey}),
            ConsensusResultCode.UNEXPECTED_ERROR);
    }
});

if (typeof globalThis.Bare === 'undefined') {
    test('V1EpochProofProposalRequest accepts a valid proposal for the same epoch after a WASM trap (#1029)', async t => {
        const {vdf, wasm} = await loadIsolatedVdf();
        const wallet = await createWallet();
        const payload = await buildProofProposalPayload(wallet);
        const validator = new V1EpochProofProposalRequest(config, {
            ...createState(),
            verifyProposalVdf: vdf.verifyWesolowski,
        });
        const validate = () => validator.validate(payload, {remotePublicKey: wallet.publicKey});

        t.is(await validate(), true, 'the signed proposal is valid before the trap');
        // This instance stays broken. Only a fresh instance can verify the next proposal.
        const failed = wasm.current;
        failed._vdf_verify_wesolowski = () => {
            throw new globalThis.WebAssembly.RuntimeError('simulated verifier trap');
        };
        await assertProtocolError(t, validate, ConsensusResultCode.UNEXPECTED_ERROR);
        t.is(await validate(), true, 'the same validator accepts the proof without a restart');
        t.not(wasm.current, failed, 'the failed WASM instance was replaced');
    });
}

test('V1EpochProofProposalRequest accepts proposer address matching remote public key', async t => {
    const wallet = await createWallet(testKeyPair1);
    const validator = new V1EpochProofProposalRequest(config, createState());
    const proposer = addressToBuffer(wallet.address, config.addressPrefix);

    validator.assertAddressWithRemotePublicKey(proposer, wallet.publicKey);

    t.pass();
});

test('V1EpochProofProposalRequest rejects proposer address mismatched with remote public key', async t => {
    const wallet = await createWallet(testKeyPair1);
    const otherWallet = await createWallet(testKeyPair2);
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);

    await assertProtocolError(
        t,
        () => validator.validate(payload, {remotePublicKey: otherWallet.publicKey}),
        ConsensusResultCode.PUBLIC_KEY_MISMATCH,
        'Address does not match remote public key'
    );
});

test('V1EpochProofProposalRequest rejects invalid proposer address as protocol error', async t => {
    const wallet = await createWallet(testKeyPair1);
    const validator = new V1EpochProofProposalRequest(config, createState());
    const invalidProposer = b4a.alloc(config.addressLength, 1);

    try {
        validator.assertAddressWithRemotePublicKey(invalidProposer, wallet.publicKey);
        t.fail('should throw');
    } catch (error) {
        t.ok(error instanceof V1ConsensusProtocolError);
        t.is(error.resultCode, ConsensusResultCode.ADDRESS_INVALID);
        t.ok(error.message.includes('Address is invalid'));
    }
});

test('V1EpochProofProposalRequest rejects invalid proof proposal network id', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);
    const fakeNetworkId = config.networkId === 1 ? 2 : 1;
    const fakePayload = {
        ...payload,
        proof_proposal: {
            ...payload.proof_proposal,
            network_id: uint16ToBuffer(fakeNetworkId)
        }
    };

    await assertProtocolError(
        t,
        async () => validator.validate(fakePayload, {remotePublicKey: wallet.publicKey}),
        ConsensusResultCode.WRONG_NETWORK_ID,
        'Invalid proof proposal network id'
    );
});

test('V1EpochProofProposalRequest rejects missing payload type as invalid payload', async t => {
    const validator = new V1EpochProofProposalRequest(config, createState());

    await assertProtocolError(
        t,
        () => validator.isPayloadSchemaValid(undefined),
        ConsensusResultCode.INVALID_PAYLOAD,
        'Payload or payload type is missing'
    );
});

test('V1EpochProofProposalRequest rejects invalid operation type', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);

    await assertProtocolError(
        t,
        () => validator.isPayloadSchemaValid({...payload, type: 'proof'}),
        ConsensusResultCode.OPERATION_TYPE_INVALID,
        'Operation type must be an integer'
    );

    await assertProtocolError(
        t,
        () => validator.isPayloadSchemaValid({...payload, type: ConsensusOperationType.UNSPECIFIED}),
        ConsensusResultCode.OPERATION_TYPE_INVALID,
        'Operation type is unspecified'
    );

    await assertProtocolError(
        t,
        () => validator.isPayloadSchemaValid({...payload, type: 999}),
        ConsensusResultCode.OPERATION_TYPE_INVALID,
        'Unknown operation type'
    );
});

test('V1EpochProofProposalRequest rejects invalid proof proposal schema with schema result code', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState());
    const payload = await buildProofProposalPayload(wallet);
    const invalidPayload = {
        ...payload,
        proof_proposal: {
            ...payload.proof_proposal,
            signature: b4a.alloc(63, 1)
        }
    };

    await assertProtocolError(
        t,
        () => validator.isPayloadSchemaValid(invalidPayload),
        ConsensusResultCode.SCHEMA_VALIDATION_FAILED,
        'Payload is invalid'
    );
});

test('V1EpochProofProposalRequest rejects proof proposal epoch that is not next epoch', async t => {
    const wallet = await createWallet();
    const validator = new V1EpochProofProposalRequest(config, createState({currentEpoch: 0n}));
    const payload = await buildProofProposalPayload(wallet, {epoch: 2});

    try {
        await validator.validate(payload, {remotePublicKey: wallet.publicKey});
        t.fail('should reject');
    } catch (error) {
        t.ok(error instanceof V1ConsensusProtocolError);
        t.is(error.resultCode, ConsensusResultCode.EPOCH_INVALID);
        t.is(error.message, 'Unexpected epoch. Proof proposal must be 1 but got 2');
    }
});

test('V1EpochProofProposalRequest rejects previous epoch record hash mismatch', async t => {
    const wallet = await createWallet();
    const expectedHash = await buildGenesisEpochHash(wallet);
    const payloadHash = b4a.alloc(32, 2);
    const validator = new V1EpochProofProposalRequest(config, createState({
        currentEpoch: 0n,
        currentEpochHash: expectedHash
    }));
    const payload = await buildProofProposalPayload(wallet, {
        previousEpochRecordHash: payloadHash
    });
    const expectedMessage = `Previous epoch record hash mismatch for epoch 0: expected ${expectedHash.toString('hex')}, got ${payloadHash.toString('hex')}`;

    try {
        await validator.validate(payload, {remotePublicKey: wallet.publicKey});
        t.fail('should reject');
    } catch (error) {
        t.ok(error instanceof V1ConsensusProtocolError);
        t.is(error.resultCode, ConsensusResultCode.PREVIOUS_EPOCH_RECORD_HASH_INVALID);
        t.is(error.message, expectedMessage);
    }
});

test('V1EpochProofProposalRequest wraps state failures as protocol errors', async t => {
    const wallet = await createWallet();
    const stateError = new Error('State storage is unavailable.');
    const validator = new V1EpochProofProposalRequest(config, {
        ...createState(),
        requireCurrentEpoch: async () => {
            throw stateError;
        }
    });
    const payload = await buildProofProposalPayload(wallet);

    try {
        await validator.validate(payload, {remotePublicKey: wallet.publicKey});
        t.fail('should reject');
    } catch (error) {
        t.ok(error instanceof V1ConsensusProtocolError);
        t.is(error.resultCode, ConsensusResultCode.UNEXPECTED_ERROR);
        t.is(error.message, 'State storage is unavailable.');
        t.is(error.cause, stateError);
    }
});
