import {OperationType} from "./constants.js";
import {createMessage} from "./buffer.js";

// Keep the signed bytes identical to the validator message checked by apply.
export function createValidatorSigningMessage(networkId, txHash, nonce, operationType) {
    return createMessage(networkId, txHash, nonce, operationType);
}

const isCoreAdmin = type => {
    return [
        OperationType.ADD_ADMIN,
        OperationType.DISABLE_INITIALIZATION,
    ].includes(type);
}

const isAdminControl = type => {
    return [
        OperationType.APPEND_WHITELIST,
        OperationType.ADD_INDEXER,
        OperationType.REMOVE_INDEXER,
        OperationType.BAN_VALIDATOR,
    ].includes(type);
}

const isRoleAccess = type => {
    return [
        OperationType.ADD_WRITER,
        OperationType.REMOVE_WRITER,
        OperationType.ADMIN_RECOVERY,
    ].includes(type);
}

const isTransaction = type => {
    return [
        OperationType.TX
    ].includes(type);
}

const isBootstrapDeployment = type => {
    return [
        OperationType.BOOTSTRAP_DEPLOYMENT
    ].includes(type);
}

const isTransfer = type => {
    return [
        OperationType.TRANSFER
    ].includes(type);
}

const isBalanceInitialization = type => {
    return [
        OperationType.BALANCE_INITIALIZATION
    ].includes(type);
}

const isHtlc = type => {
    return [
        OperationType.HTLC_LOCK,
        OperationType.HTLC_CLAIM,
        OperationType.HTLC_REFUND
    ].includes(type);
}
const isSetEpoch = type => {
    return [
        OperationType.SET_EPOCH
    ].includes(type);
}

const isConsensusControl = type => {
    return [
        OperationType.SET_GENESIS_EPOCH,
        OperationType.SET_CONSENSUS_CONFIG
    ].includes(type);
}

const operationToPayload = type => {
    const fromTo = [
        {
            condition: isCoreAdmin,
            jsonPath: 'cao'
        },
        {
            condition: isAdminControl,
            jsonPath: 'aco'
        },
        {
            condition: isRoleAccess,
            jsonPath: 'rao'
        },
        {
            condition: isTransaction,
            jsonPath: 'txo'
        },
        {
            condition: isBootstrapDeployment,
            jsonPath: 'bdo'
        },
        {
            condition: isTransfer,
            jsonPath: 'tro'
        },
        {
            condition: isBalanceInitialization,
            jsonPath: 'bio'
        },
        {
            condition: type => type === OperationType.HTLC_LOCK,
            jsonPath: 'hlo'
        },
        {
            condition: type => type === OperationType.HTLC_CLAIM,
            jsonPath: 'hco'
        },
        {
            condition: type => type === OperationType.HTLC_REFUND,
            jsonPath: 'hro'
        },
        {
            condition: isSetEpoch,
            jsonPath: 'seo'
        },
        {
            condition: isConsensusControl,
            jsonPath: 'cco'
        }
    ]
    const match = fromTo.find(entry => !!entry.condition(type))
    return match?.jsonPath
}

export {
    isCoreAdmin,
    isAdminControl,
    isRoleAccess,
    isTransaction,
    isBootstrapDeployment,
    operationToPayload,
    isTransfer,
    isBalanceInitialization,
    isHtlc,
    isSetEpoch,
    isConsensusControl
}
