import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { OperationType } from '../../../../utils/constants.js';
import { createMessage, NULL_BUFFER, ZERO_WK } from '../../../../utils/buffer.js';
import addressUtils from '../../utils/address.js';
import { Status } from '../../utils/transaction.js';

// Both writer operations verify the same signed fields against the current batch.
export async function validateWriterOperation(state, type, op, base, node, batch) {
    if (!state._stateValidationSchema.validateRoleAccessOperation(op)) {
        return state._failApply("Contract schema validation failed.");
    }

    // if transaction is not complete, do not process it.
    if (!Object.hasOwn(op.rao, "vs") || !Object.hasOwn(op.rao, "va") || !Object.hasOwn(op.rao, "vn")) {
        return state._failApply("Operation is not complete.");
    }

    // for additional security, nonces should be different.
    if (b4a.equals(op.rao.in, op.rao.vn)) {
        return state._failApply("Nonces should not be the same.");
    }

    // addresses should be different.
    if (b4a.equals(op.address, op.rao.va)) {
        return state._failApply("Addresses should be different.");
    }

    // signatures should be different.
    if (b4a.equals(op.rao.is, op.rao.vs)) {
        return state._failApply("Signatures should be different.");
    }

    // Extract and validate the requester address
    const requesterAddressBuffer = op.address;
    const requesterAddressString = addressUtils.bufferToAddress(requesterAddressBuffer, state._config.addressPrefix);
    if (requesterAddressString === null) {
        return state._failApply("Requester address is invalid.");
    }

    const requesterPublicKey = tracCryptoApi.address.decodeSafe(requesterAddressString);
    if (b4a.equals(requesterPublicKey, NULL_BUFFER)) {
        return state._failApply("Error while decoding requester public key.");
    }

    if (type === OperationType.ADD_WRITER && b4a.equals(op.rao.iw, ZERO_WK)) {
        return state._failApply("Writer cannot initialize with zero-writer-key.");
    }

    // verify requester signature
    const requesterMessage = createMessage(
        state._config.networkId,
        op.rao.txv,
        op.rao.iw,
        op.rao.in,
        type
    );

    if (requesterMessage.length === 0) {
        return state._failApply("Invalid requester message.");
    }

    const hash = await tracCryptoApi.hash.blake3Safe(requesterMessage);
    if (!b4a.equals(hash, op.rao.tx)) {
        return state._failApply("Message hash does not match the tx_hash.");
    }

    const isRequesterMessageVerified = tracCryptoApi.signature.verify(op.rao.is, op.rao.tx, requesterPublicKey);
    const txHashHexString = op.rao.tx.toString('hex');
    if (!isRequesterMessageVerified) {
        return state._failApply("Failed to verify message signature.");
    }

    // verify validator signature
    const validatorAddress = op.rao.va;
    const validatorAddressString = addressUtils.bufferToAddress(validatorAddress, state._config.addressPrefix);
    if (validatorAddressString === null) {
        return state._failApply(type === OperationType.ADD_WRITER
            ? "Failed to validate validator address."
            : "Failed to verify validator address.");
    }

    // validate validator public key
    const validatorPublicKey = tracCryptoApi.address.decodeSafe(validatorAddressString);
    if (b4a.equals(validatorPublicKey, NULL_BUFFER)) {
        return state._failApply("Failed to decode validator public key.");
    }

    // recreate validator message
    const validatorMessage = createMessage(
        state._config.networkId,
        op.rao.tx,
        op.rao.vn,
        type
    );

    if (validatorMessage.length === 0) {
        return state._failApply("Invalid validator message.");
    }

    const validatorHash = await tracCryptoApi.hash.blake3Safe(validatorMessage);
    const isValidatorMessageVerified = tracCryptoApi.signature.verify(op.rao.vs, validatorHash, validatorPublicKey);
    if (!isValidatorMessageVerified) {
        return state._failApply("Failed to verify validator message signature.");
    }

    // verify tx validity - prevent deferred execution attack
    const indexersSequenceState = await state._getIndexerSequenceStateApply(base);
    if (indexersSequenceState === null) {
        return state._failApply("Indexer sequence state is invalid.");
    }

    if (!b4a.equals(op.rao.txv, indexersSequenceState)) {
        return state._failApply("Transaction was not executed.");
    }

    const validatorEntryBuffer = await state._getEntryApply(validatorAddressString, batch);

    // Validator consistency checks
    const isValidatorValid = await state._isValidatorValidApply(validatorEntryBuffer, node, op);
    if (!isValidatorValid) {
        return state._failApply("Validator consistency check failed.");
    }

    // anti-replay attack
    const opEntry = await state._getEntryApply(txHashHexString, batch);
    if (opEntry !== null) {
        return state._ignoreApply("Operation has already been applied.");
    }

    return {
        status: Status.SUCCESS,
        requesterAddressString,
        requesterPublicKey,
        validatorAddressString,
        validatorEntryBuffer,
        txHashHexString
    };
}
