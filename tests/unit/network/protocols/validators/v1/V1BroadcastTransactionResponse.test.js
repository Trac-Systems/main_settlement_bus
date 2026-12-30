import {test} from 'brittle';
import b4a from 'b4a';
import Autobase from 'autobase';
import Hypercore from 'hypercore';
import tracCryptoApi from 'trac-crypto-api';
import {WalletProvider} from 'trac-wallet';

import V1BroadcastTransactionResponse, {extractRequiredVaFromDecodedTx} from '../../../../../../src/core/network/protocols/validators/v1/validators/V1BroadcastTransactionResponse.js';
import {V1ProtocolError} from '../../../../../../src/core/network/protocols/validators/v1/V1ProtocolError.js';
import StateValidationSchema from '../../../../../../src/core/state/validators/StateValidationSchema.js';
import {
    unsafeEncodeApplyOperation,
    unsafeDecodeApplyOperation,
} from '../../../../../../src/codecs/apply/applyOperationCodec.js';
import {addressToBuffer} from '../../../../../../src/core/state/utils/address.js';
import {$TNK} from '../../../../../../src/core/state/utils/balance.js';
import {networkMessageFactory} from '../../../../../../src/messages/network/v1/networkMessageFactory.js';
import {applyStateMessageFactory} from '../../../../../../src/messages/state/applyStateMessageFactory.js';
import {operationToPayload} from '../../../../../../src/utils/applyOperations.js';
import {createMessage} from '../../../../../../src/utils/buffer.js';
import {generateUUID, publicKeyToAddress} from '../../../../../../src/utils/helpers.js';
import {NETWORK_CAPABILITIES, NetworkOperationType, OperationType, NetworkResultCode} from '../../../../../../src/utils/constants.js';
import { config } from '../../../../../helpers/config.js';
import { createState } from '../../../utils/createState.js';
import {
    buildBootstrapDeploymentPayload,
    buildHtlcLockPayload,
    buildRoleAccessPayload,
    buildTransactionPayload,
    buildTransferPayload,
    DEFAULT_TX_VALIDITY,
} from '../../../utils/sharedValidatorTestUtils.js';
import protobufFixtures from '../../../../../fixtures/applyOperation.fixtures.js';
import { testKeyPair1, testKeyPair2 } from '../../../../../fixtures/apply.fixtures.js';

const remotePublicKey = b4a.from(testKeyPair1.publicKey, 'hex');
const remoteAddressBuffer = addressToBuffer(publicKeyToAddress(remotePublicKey, config), config.addressPrefix);
const writerManifest = {signers: [{publicKey: b4a.alloc(32, 2)}]};
const writerKey = Hypercore.key(writerManifest);
const completeClaim = () => ({
    ...protobufFixtures.validHtlcClaimOperation,
    hco: {
        ...protobufFixtures.validHtlcClaimOperation.hco,
        va: remoteAddressBuffer,
        vn: b4a.alloc(32, 0x53),
        vs: b4a.alloc(64, 0x54)
    }
});
const completeRefund = () => ({
    ...protobufFixtures.validHtlcRefundOperation,
    hro: {
        ...protobufFixtures.validHtlcRefundOperation.hro,
        va: remoteAddressBuffer
    }
});

const defaultStateOverrides = {
    registeredWriterKeys: new Map([[b4a.toString(writerKey, 'hex'), remoteAddressBuffer]]),
    signedEntries: new Map([[
        b4a.toString(remoteAddressBuffer),
        {
            isWriter: true,
            wk: writerKey,
        }
    ]]),
};

const createValidator = (stateOverrides = {}) =>
    new V1BroadcastTransactionResponse(createState({
        ...defaultStateOverrides,
        ...stateOverrides
    }), config);

async function signCompletion(wallet, request, vn = b4a.alloc(32, 0x53)) {
    const key = operationToPayload(request.type);
    const operation = request[key];
    const message = createMessage(config.networkId, operation.tx, vn, request.type);
    const vs = wallet.sign(await tracCryptoApi.hash.blake3(message));
    return {...request, [key]: {...operation, va: remoteAddressBuffer, vn, vs}};
}

async function validateProvenOperation(wallet, request, complete) {
    // Stand in for proof verification while keeping both signatures and the block encoding real.
    const validator = createValidator({
        verifyProofOfPublication: async value => ({proof: {block: {value}, manifest: writerManifest}})
    });
    const block = Autobase.encodeValue(unsafeEncodeApplyOperation(complete));
    const response = await networkMessageFactory(wallet, config).buildBroadcastTransactionResponse(
        generateUUID(), NETWORK_CAPABILITIES, NetworkResultCode.RESULT_CODE_OK, block, Date.now()
    );
    return validator.validate(response, {remotePublicKey}, {
        requestType: NetworkOperationType.BROADCAST_TRANSACTION_REQUEST,
        requestedTo: testKeyPair1.publicKey,
        requestTxData: unsafeEncodeApplyOperation(request)
    });
}

const overrideCheckMethods = (t, overrides) => {
    const originals = {};
    for (const [name, impl] of Object.entries(overrides)) {
        originals[name] = StateValidationSchema.prototype[name];
        StateValidationSchema.prototype[name] = impl;
    }

    t.teardown(() => {
        for (const [name, original] of Object.entries(originals)) {
            StateValidationSchema.prototype[name] = original;
        }
    });
};

const overrideFunction = (t, target, key, replacement) => {
    const original = target[key];
    target[key] = replacement;
    t.teardown(() => {
        target[key] = original;
    });
};

test('extractRequiredVaFromDecodedTx throws VALIDATOR_TX_OBJECT_INVALID for non-object', t => {
    try {
        extractRequiredVaFromDecodedTx(null);
        t.fail('expected throw');
    } catch (err) {
        t.is(err.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_TX_OBJECT_INVALID);
    }
});

test('extractRequiredVaFromDecodedTx throws VALIDATOR_VA_MISSING when va is missing', t => {
    try {
        extractRequiredVaFromDecodedTx({type: 1, txo: {tx: b4a.alloc(32)}});
        t.fail('expected throw');
    } catch (err) {
        t.is(err.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_VA_MISSING);
    }
});

test('extractRequiredVaFromDecodedTx returns va buffer when present', t => {
    const va = b4a.alloc(39, 1);
    const extracted = extractRequiredVaFromDecodedTx({
        type: OperationType.TX,
        txo: {va}
    });

    t.ok(b4a.equals(extracted, va));
});

test('validate skips proof validation when result code is non-OK', async t => {
    const validator = createValidator();
    let proofCalled = false;

    validator.isPayloadSchemaValid = () => true;
    validator.validateResponseType = () => true;
    validator.validatePeerCorrectness = () => true;
    validator.validateSignature = async () => true;
    validator.verifyProofOfPublication = async () => {
        proofCalled = true;
        return {};
    };

    const payload = {
        broadcast_transaction_response: {
            result: NetworkResultCode.RESULT_CODE_TIMEOUT,
        }
    };

    const result = await validator.validate(
        payload,
        { remotePublicKey: b4a.alloc(32, 1) },
        {},
        null
    );

    t.is(result, true);
    t.absent(proofCalled);
});

test('validate runs proof validation pipeline when result code is OK', async t => {
    const validator = createValidator();
    const calls = [];

    validator.isPayloadSchemaValid = () => calls.push('schema');
    validator.validateResponseType = () => calls.push('type');
    validator.validatePeerCorrectness = () => calls.push('peer');
    validator.validateSignature = async () => calls.push('signature');
    validator.verifyProofOfPublication = async () => {
        calls.push('proof');
        return { proof: {}, manifest: {} };
    };
    validator.assertProofPayloadMatchesRequestPayload = async () => {
        calls.push('assert-proof-payload');
        return {
            validatorDecodedTx: { type: OperationType.TX, txo: { va: remoteAddressBuffer } },
            manifest: {}
        };
    };
    validator.validateDecodedCompletePayloadSchema = () => calls.push('schema-complete');
    validator.validateWritingKey = async () => {
        calls.push('writer-key');
        return {
            writerKeyFromManifest: writerKey,
            validatorAddressCorrelatedWithManifest: remoteAddressBuffer
        };
    };
    validator.validateValidatorCorrectness = async () => calls.push('validator-correctness');
    validator.validateValidatorCompletion = async () => calls.push('validator-completion');

    const result = await validator.validate(
        { broadcast_transaction_response: { result: NetworkResultCode.RESULT_CODE_OK } },
        { remotePublicKey },
        { requestTxData: b4a.alloc(1), requestedTo: b4a.toString(remotePublicKey, 'hex') },
        {}
    );

    t.is(result, true);
    t.alike(calls, [
        'schema',
        'type',
        'peer',
        'signature',
        'proof',
        'assert-proof-payload',
        'schema-complete',
        'writer-key',
        'validator-correctness',
        'validator-completion'
    ]);
});

test('validate rejects TX_COMMITTED_RECEIPT_MISSING as validator internal error', async t => {
    const validator = createValidator();

    validator.isPayloadSchemaValid = () => true;
    validator.validateResponseType = () => true;
    validator.validatePeerCorrectness = () => true;
    validator.validateSignature = async () => true;

    const payload = {
        broadcast_transaction_response: {
            result: NetworkResultCode.RESULT_CODE_TX_COMMITTED_RECEIPT_MISSING,
        }
    };

    try {
        await validator.validate(
            payload,
            { remotePublicKey: b4a.alloc(32, 1) },
            {},
            null
        );
        t.fail('expected validate to throw');
    } catch (error) {
        t.ok(error instanceof V1ProtocolError);
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_TX_COMMITTED_RECEIPT_MISSING);
    }
});

test('validateDecodedCompletePayloadSchema throws for missing, unknown and unsupported types', t => {
    const validator = createValidator();

    try {
        validator.validateDecodedCompletePayloadSchema({});
        t.fail('expected missing type to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_TX_TYPE_INVALID);
    }

    try {
        validator.validateDecodedCompletePayloadSchema({ type: 9999 });
        t.fail('expected unknown type to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_TX_TYPE_UNKNOWN);
    }

    try {
        validator.validateDecodedCompletePayloadSchema({ type: OperationType.ADD_ADMIN });
        t.fail('expected unsupported type to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_TX_TYPE_UNSUPPORTED);
    }
});

test('validateDecodedCompletePayloadSchema selects proper validators for supported operation types', t => {
    const validator = createValidator();
    const called = [];

    overrideCheckMethods(t, {
        validateRoleAccessOperation: () => {
            called.push('role');
            return true;
        },
        validateBootstrapDeploymentOperation: () => {
            called.push('bootstrap');
            return true;
        },
        validateTransactionOperation: () => {
            called.push('tx');
            return true;
        },
        validateTransferOperation: () => {
            called.push('transfer');
            return true;
        },
        validateHtlcClaimOperation: () => {
            called.push('claim');
            return true;
        },
        validateHtlcRefundOperation: () => {
            called.push('refund');
            return true;
        },
    });

    validator.validateDecodedCompletePayloadSchema({ type: OperationType.ADD_WRITER });
    validator.validateDecodedCompletePayloadSchema({ type: OperationType.BOOTSTRAP_DEPLOYMENT });
    validator.validateDecodedCompletePayloadSchema({ type: OperationType.TX });
    validator.validateDecodedCompletePayloadSchema({ type: OperationType.TRANSFER });
    validator.validateDecodedCompletePayloadSchema(completeClaim());
    validator.validateDecodedCompletePayloadSchema(completeRefund());

    t.alike(called, ['role', 'bootstrap', 'tx', 'transfer', 'claim', 'refund']);
});

test('validateDecodedCompletePayloadSchema requires complete refund validator metadata', t => {
    const validator = createValidator();
    validator.validateDecodedCompletePayloadSchema(completeRefund());

    for (const field of ['va', 'vn', 'vs']) {
        const incomplete = completeRefund();
        delete incomplete.hro[field];
        try {
            validator.validateDecodedCompletePayloadSchema(incomplete);
            t.fail(`expected missing ${field} to be rejected`);
        } catch (error) {
            t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_SCHEMA_INVALID);
        }
    }
});

test('validateDecodedCompletePayloadSchema requires complete claim validator metadata', t => {
    const validator = createValidator();
    validator.validateDecodedCompletePayloadSchema(completeClaim());

    for (const field of ['va', 'vn', 'vs']) {
        const incomplete = completeClaim();
        delete incomplete.hco[field];
        try {
            validator.validateDecodedCompletePayloadSchema(incomplete);
            t.fail(`expected missing ${field} to be rejected`);
        } catch (error) {
            t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_SCHEMA_INVALID);
        }
    }

    const invalid = {
        ...completeClaim(),
        hco: {...completeClaim().hco, li: b4a.alloc(1)}
    };
    try {
        validator.validateDecodedCompletePayloadSchema(invalid);
        t.fail('expected invalid claim lock ID to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_SCHEMA_INVALID);
    }
});

test('validate checks the validator signature inside a signed OK response for every supported operation', async t => {
    const wallet = await new WalletProvider(config).fromSecretKey(testKeyPair1.secretKey);
    const requester = await new WalletProvider(config).fromSecretKey(testKeyPair2.secretKey);
    const lockId = b4a.alloc(32, 0x44);
    const requests = [
        await buildRoleAccessPayload(OperationType.ADD_WRITER, requester),
        await buildRoleAccessPayload(OperationType.REMOVE_WRITER, requester),
        await buildRoleAccessPayload(OperationType.ADMIN_RECOVERY, requester),
        await buildBootstrapDeploymentPayload(requester),
        await buildTransactionPayload(requester),
        await buildTransferPayload(requester, wallet.address, $TNK(1n)),
        await buildHtlcLockPayload(requester, wallet.address),
        await applyStateMessageFactory(requester, config).buildPartialHtlcClaimOperationMessage(
            requester.address, DEFAULT_TX_VALIDITY, lockId, b4a.alloc(32, 0x55)
        ),
        await applyStateMessageFactory(requester, config).buildPartialHtlcRefundOperationMessage(
            requester.address, DEFAULT_TX_VALIDITY, lockId
        )
    ];

    for (const request of requests) {
        const complete = await signCompletion(wallet, request);
        t.ok(await validateProvenOperation(wallet, request, complete), `valid completion for type ${request.type}`);

        complete[operationToPayload(request.type)].vs[0] ^= 1;
        await t.exception(validateProvenOperation(wallet, request, complete), {
            name: 'V1ProtocolError', resultCode: NetworkResultCode.RESULT_CODE_TX_SIGNATURE_INVALID
        }, `invalid completion signature for type ${request.type}`);
    }
});

test('validate rejects a transfer when the validator reuses requester fields', async t => {
    const wallet = await new WalletProvider(config).fromSecretKey(testKeyPair1.secretKey);
    const requester = await new WalletProvider(config).fromSecretKey(testKeyPair2.secretKey);
    const request = await buildTransferPayload(requester, wallet.address, $TNK(1n));

    const sameNonce = await signCompletion(wallet, request, request.tro.in);
    await t.exception(validateProvenOperation(wallet, request, sameNonce), {
        name: 'V1ProtocolError', resultCode: NetworkResultCode.RESULT_CODE_TX_INVALID_PAYLOAD
    }, 'equal nonces even with a valid validator signature');

    const sameSignature = await signCompletion(wallet, request);
    sameSignature.tro.vs = request.tro.is;
    await t.exception(validateProvenOperation(wallet, request, sameSignature), {
        name: 'V1ProtocolError', resultCode: NetworkResultCode.RESULT_CODE_TX_INVALID_PAYLOAD
    }, 'equal signatures');

    const selfRequest = await buildTransferPayload(wallet, requester.address, $TNK(1n));
    const sameAddress = await signCompletion(wallet, selfRequest);
    await t.exception(validateProvenOperation(wallet, selfRequest, sameAddress), {
        name: 'V1ProtocolError', resultCode: NetworkResultCode.RESULT_CODE_SELF_VALIDATION_FORBIDDEN
    }, 'equal addresses even when both signatures are valid');
});

test('validateDecodedCompletePayloadSchema throws VALIDATOR_RESPONSE_SCHEMA_INVALID when selected validator fails', t => {
    const validator = createValidator();

    overrideCheckMethods(t, {
        validateTransactionOperation: () => false,
    });

    try {
        validator.validateDecodedCompletePayloadSchema({ type: OperationType.TX });
        t.fail('expected schema invalid');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_SCHEMA_INVALID);
    }
});

test('validateDecodedCompletePayloadSchema requires all HTLC lock validator metadata', t => {
    const validator = createValidator();
    const fields = ['va', 'vn', 'vs'];

    for (let mask = 0; mask < 8; mask++) {
        const operation = {
            ...protobufFixtures.validHtlcLockOperation,
            hlo: {...protobufFixtures.validHtlcLockOperation.hlo}
        };
        for (let index = 0; index < fields.length; index++) {
            if (!(mask & (1 << index))) delete operation.hlo[fields[index]];
        }

        if (mask === 7) {
            validator.validateDecodedCompletePayloadSchema(operation);
            t.pass('a complete lock is accepted');
            continue;
        }

        try {
            validator.validateDecodedCompletePayloadSchema(operation);
            t.fail(`expected metadata combination ${mask} to be rejected`);
        } catch (error) {
            t.ok(error instanceof V1ProtocolError);
            t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_RESPONSE_SCHEMA_INVALID);
        }
    }
});

test('verifyProofOfPublication delegates verification to state instance', async t => {
    const proof = b4a.from('deadbeef', 'hex');
    const validator = createValidator({
        verifyProofOfPublication: receivedProof => {
            t.ok(b4a.equals(receivedProof, proof));
            return { ok: true };
        }
    });

    const result = await validator.verifyProofOfPublication({
        broadcast_transaction_response: {
            proof,
        }
    });

    t.alike(result, { ok: true });
});

test('assertProofPayloadMatchesRequestPayload throws when pending request tx data is missing', async t => {
    const validator = createValidator();

    try {
        await validator.assertProofPayloadMatchesRequestPayload(
            { proof: { block: { value: b4a.alloc(1) }, manifest: {} } },
            { requestTxData: null }
        );
        t.fail('expected missing tx data to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_PENDING_REQUEST_MISSING_TX_DATA);
    }
});

test('assertProofPayloadMatchesRequestPayload throws PROOF_PAYLOAD_MISMATCH when decoded payloads differ', async t => {
    const validator = createValidator();

    const requestTxData = unsafeEncodeApplyOperation(protobufFixtures.validPartialTransactionOperation);
    const responseTxData = unsafeEncodeApplyOperation(protobufFixtures.validPartialTransferOperation);

    overrideFunction(t, Autobase, 'decodeValue', async () => responseTxData);

    try {
        await validator.assertProofPayloadMatchesRequestPayload(
            {
                proof: {
                    block: { value: b4a.alloc(1) },
                    manifest: {}
                }
            },
            { requestTxData }
        );
        t.fail('expected payload mismatch');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_PROOF_PAYLOAD_MISMATCH);
    }
});

test('assertProofPayloadMatchesRequestPayload rejects a claim with a changed preimage', async t => {
    const validator = createValidator();
    const requestTxData = unsafeEncodeApplyOperation(protobufFixtures.validHtlcClaimOperation);
    const changedClaim = {
        ...protobufFixtures.validHtlcClaimOperation,
        hco: {...protobufFixtures.validHtlcClaimOperation.hco, pi: b4a.alloc(32, 0x71)}
    };
    overrideFunction(t, Autobase, 'decodeValue', async () => unsafeEncodeApplyOperation(changedClaim));

    try {
        await validator.assertProofPayloadMatchesRequestPayload(
            {proof: {block: {value: b4a.alloc(1)}, manifest: {}}},
            {requestTxData}
        );
        t.fail('expected changed claim preimage to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_PROOF_PAYLOAD_MISMATCH);
    }
});

test('assertProofPayloadMatchesRequestPayload rejects a refund with a changed lock ID', async t => {
    const validator = createValidator();
    const requestTxData = unsafeEncodeApplyOperation(protobufFixtures.validPartialHtlcRefundOperation);
    const changedRefund = {
        ...completeRefund(),
        hro: {...completeRefund().hro, li: b4a.alloc(32, 0x71)}
    };
    overrideFunction(t, Autobase, 'decodeValue', async () => unsafeEncodeApplyOperation(changedRefund));

    try {
        await validator.assertProofPayloadMatchesRequestPayload(
            {proof: {block: {value: b4a.alloc(1)}, manifest: {}}},
            {requestTxData}
        );
        t.fail('expected changed refund lock ID to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_PROOF_PAYLOAD_MISMATCH);
    }
});

test('assertProofPayloadMatchesRequestPayload strips validator metadata before comparison', async t => {
    const validator = createValidator();

    const requestPayload = structuredClone(protobufFixtures.validTransactionOperation);
    requestPayload.txo.va = null;
    requestPayload.txo.vn = null;
    requestPayload.txo.vs = null;
    const requestTxData = unsafeEncodeApplyOperation(requestPayload);
    const responseTxData = unsafeEncodeApplyOperation(protobufFixtures.validTransactionOperation);
    const manifest = { signers: [] };

    overrideFunction(t, Autobase, 'decodeValue', async () => responseTxData);

    const result = await validator.assertProofPayloadMatchesRequestPayload(
        {
            proof: {
                block: { value: b4a.alloc(1) },
                manifest,
            }
        },
        { requestTxData }
    );

    t.is(result.validatorDecodedTx.type, OperationType.TX);
    t.alike(result.manifest, manifest);

    const decodedResponse = unsafeDecodeApplyOperation(responseTxData);
    t.alike(result.validatorDecodedTx, decodedResponse);
});

test('validateWritingKey throws when writer key is not registered', async t => {
    const validator = createValidator({
        getRegisteredWriterKey: async () => null
    });

    overrideFunction(t, Hypercore, 'key', () => writerKey);

    try {
        await validator.validateWritingKey({}, {});
        t.fail('expected validateWritingKey to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_WRITER_KEY_NOT_REGISTERED);
    }
});

test('validateWritingKey returns writer key and correlated validator address', async t => {
    const registeredAddress = b4a.alloc(39, 7);
    const validator = createValidator({
        getRegisteredWriterKey: async writerKeyHex => {
            t.is(writerKeyHex, b4a.toString(writerKey, 'hex'));
            return registeredAddress;
        }
    });

    overrideFunction(t, Hypercore, 'key', () => writerKey);

    const result = await validator.validateWritingKey({}, {});

    t.ok(b4a.equals(result.writerKeyFromManifest, writerKey));
    t.ok(b4a.equals(result.validatorAddressCorrelatedWithManifest, registeredAddress));
});

test('validateValidatorCorrectness throws VALIDATOR_ADDRESS_MISMATCH when tx va differs from connection-derived address', async t => {
    const validator = createValidator({
        getNodeEntry: async () => null
    });

    try {
        await validator.validateValidatorCorrectness(
            { txo: { va: b4a.alloc(remoteAddressBuffer.length, 9) } },
            remotePublicKey,
            writerKey,
            remoteAddressBuffer
        );
        t.fail('expected address mismatch');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_ADDRESS_MISMATCH);
    }
});

test('validateValidatorCorrectness throws VALIDATOR_ADDRESS_MISMATCH when tx va differs from manifest-correlated address', async t => {
    const validator = createValidator({
        getNodeEntry: async () => null
    });

    try {
        await validator.validateValidatorCorrectness(
            { txo: { va: remoteAddressBuffer } },
            remotePublicKey,
            writerKey,
            b4a.alloc(remoteAddressBuffer.length, 8)
        );
        t.fail('expected address mismatch');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_ADDRESS_MISMATCH);
    }
});

test('validateValidatorCorrectness throws VALIDATOR_NODE_ENTRY_NOT_FOUND when state has no node entry', async t => {
    const validator = createValidator({
        getNodeEntry: async () => null
    });

    try {
        await validator.validateValidatorCorrectness(
            { txo: { va: remoteAddressBuffer } },
            remotePublicKey,
            writerKey,
            remoteAddressBuffer
        );
        t.fail('expected missing node entry');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_NODE_ENTRY_NOT_FOUND);
    }
});

test('validateValidatorCorrectness throws VALIDATOR_NODE_NOT_WRITER when node is not a writer', async t => {
    const validator = createValidator({
        getNodeEntry: async () => ({
            isWriter: false,
            wk: writerKey,
        })
    });

    try {
        await validator.validateValidatorCorrectness(
            { txo: { va: remoteAddressBuffer } },
            remotePublicKey,
            writerKey,
            remoteAddressBuffer
        );
        t.fail('expected node-not-writer');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_NODE_NOT_WRITER);
    }
});

test('validateValidatorCorrectness throws VALIDATOR_WRITER_KEY_MISMATCH when state writer key differs', async t => {
    const validator = createValidator({
        getNodeEntry: async () => ({
            isWriter: true,
            wk: b4a.alloc(32, 99),
        })
    });

    try {
        await validator.validateValidatorCorrectness(
            { txo: { va: remoteAddressBuffer } },
            remotePublicKey,
            writerKey,
            remoteAddressBuffer
        );
        t.fail('expected writer-key mismatch');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_WRITER_KEY_MISMATCH);
    }
});

test('validateValidatorCorrectness passes when validator address and writer key are consistent', async t => {
    const validator = createValidator({
        getNodeEntry: async () => ({
            isWriter: true,
            wk: writerKey,
        })
    });

    await validator.validateValidatorCorrectness(
        { txo: { va: remoteAddressBuffer } },
        remotePublicKey,
        writerKey,
        remoteAddressBuffer
    );

    t.pass();
});

test('validateValidatorCorrectness binds claim validator metadata to the proven writer', async t => {
    const validator = createValidator();
    const claim = completeClaim();

    await validator.validateValidatorCorrectness(claim, remotePublicKey, writerKey, remoteAddressBuffer);
    t.pass('connected writer and claim validator address match');

    try {
        await validator.validateValidatorCorrectness(
            {...claim, hco: {...claim.hco, va: b4a.alloc(remoteAddressBuffer.length, 8)}},
            remotePublicKey,
            writerKey,
            remoteAddressBuffer
        );
        t.fail('expected a mismatched claim validator address to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_ADDRESS_MISMATCH);
    }

    try {
        await validator.validateValidatorCorrectness(
            claim,
            remotePublicKey,
            writerKey,
            b4a.alloc(remoteAddressBuffer.length, 8)
        );
        t.fail('expected a mismatched proof writer to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_ADDRESS_MISMATCH);
    }

    const nonWriterValidator = createValidator({
        getNodeEntry: async () => ({isWriter: false, wk: writerKey})
    });
    try {
        await nonWriterValidator.validateValidatorCorrectness(claim, remotePublicKey, writerKey, remoteAddressBuffer);
        t.fail('expected a non-writer responder to be rejected');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_VALIDATOR_NODE_NOT_WRITER);
    }
});

test('validateIfResultCodeIsValidatorInternalError throws only for TX_COMMITTED_RECEIPT_MISSING', t => {
    const validator = createValidator();

    try {
        validator.validateIfResultCodeIsValidatorInternalError(NetworkResultCode.RESULT_CODE_TX_COMMITTED_RECEIPT_MISSING);
        t.fail('expected internal error result code to throw');
    } catch (error) {
        t.is(error.resultCode, NetworkResultCode.RESULT_CODE_TX_COMMITTED_RECEIPT_MISSING);
    }

    validator.validateIfResultCodeIsValidatorInternalError(NetworkResultCode.RESULT_CODE_OK);
    t.pass();
});
