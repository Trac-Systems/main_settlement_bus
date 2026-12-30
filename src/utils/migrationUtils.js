
import { isAddressValid } from '../core/state/utils/address.js';
import tracCryptoApi from 'trac-crypto-api';
import b4a from 'b4a';
import { ZERO_LICENSE } from '../core/state/utils/nodeEntry.js';
import { OperationType, PUBLIC_KEY_LENGTH } from './constants.js';
import { ValidationError } from './errors.js';
import { safeDecodeApplyOperation } from '../codecs/apply/applyOperationCodec.js';

// The local marker is saved before append. On restart, find the actual block
// because an acknowledgement can take the next slot, or the append may never run.
export async function getPendingWhitelist(base, address) {
    const data = await base.getUserData(`msb/whitelist/v1/${address}`);
    if (!data) return null;
    const { from, txHash, writerKey, migrationNumber } = JSON.parse(b4a.toString(data));
    const { local } = base;
    const end = local.length;
    if (!/^[a-f0-9]{64}$/.test(txHash) || writerKey !== local.key.toString('hex') ||
        !Number.isSafeInteger(from) || from < 0 || from > end ||
        !Number.isSafeInteger(migrationNumber) || migrationNumber < 1) {
        throw new Error(`Invalid pending whitelist record for ${address}.`);
    }
    for (let index = from; index < end; index++) {
        const block = await local.get(index, { wait: false });
        if (!block) throw new Error(`Missing local writer block ${index} for ${address}.`);
        if (!block.node.value) continue;
        const op = safeDecodeApplyOperation(block.node.value);
        if (op?.type === OperationType.APPEND_WHITELIST && op.aco.tx.toString('hex') === txHash) {
            return { txHash, writerKey, writerLength: index + 1, migrationNumber };
        }
    }
    // The local log is complete and the operation was never published.
    await setPendingWhitelist(base, address, null);
    return null;
}

export async function setPendingWhitelist(base, address, receipt) {
    const data = receipt === null ? null : b4a.from(JSON.stringify(receipt));
    await base.setUserData(`msb/whitelist/v1/${address}`, data);
}

export async function validateAddressFromIncomingFile(stateInstance, config, address, adminEntry) {
    if (!isAddressValid(address, config.addressPrefix)) {
        throw new ValidationError(`Invalid address format: '${address}'. Please ensure all addresses are valid.`);
    }

    const publicKey = tracCryptoApi.address.decode(address);

    if (!publicKey || publicKey.length !== PUBLIC_KEY_LENGTH) {
        throw new ValidationError(`Invalid public key: '${address}'. Please ensure all addresses are valid.`);
    }

    if (address === adminEntry.address) {
        throw new ValidationError(`The admin address '${address}' cannot be included in the current operation.`);
    }

    const nodeEntry = await stateInstance.getNodeEntryUnsigned(address);

    if (nodeEntry && nodeEntry.isWhitelisted) {
        throw new ValidationError(`Whitelisted node address '${address}' cannot be included in the current operation.`);
    }

    if (nodeEntry && !b4a.equals(nodeEntry.license, ZERO_LICENSE)) {
        throw new ValidationError(`Address '${address}' has been banned/whitelisted in the past and cannot be included in the current operation.`);
    }
}

export default {
    validateAddressFromIncomingFile,
    getPendingWhitelist,
    setPendingWhitelist
};
