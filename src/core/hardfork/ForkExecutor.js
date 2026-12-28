import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import messages from 'autobase/lib/messages.js';
import SystemView from 'autobase/lib/system.js';
import adminEntry from '../state/utils/adminEntry.js';
import { EntryType, HASH_BYTE_LENGTH, SIGNATURE_BYTE_LENGTH } from '../../utils/constants.js';

const toHex = key => b4a.toString(key, 'hex');
const fromHex = key => b4a.from(key, 'hex');

/**
 * @typedef {object} ForkPlan
 * @property {number} forkId
 * @property {number|null} previousFork
 * @property {number} networkId
 * @property {string} bootstrap
 * @property {{key: string, length: number, hash: string}} system
 * @property {{key: string, length: number, hash: string}} view
 * @property {string[]} indexers Writing keys in Autobase order.
 * @property {{address: string, key: string, length: number}} admin Position of the next admin entry.
 */

/**
 * Prepares and executes the single fork operation agreed by the indexers.
 * The signing domain identifies the transition independently of package versions.
 */
export class ForkExecutor {
    constructor(fork) {
        this.fork = fork;
        this.domain = `MSB/hardfork/v1/${fork.previousFork}/${fork.id}`;
        this.prefix = b4a.from('\x00' + this.domain);
    }

    /**
     * The indexed system can lead the signed prefix by acknowledgements.
     * All application writes must already be signed.
     *
     * @param {import('autobase')} base
     * @param {import('../../config/config.js').Config} config
     * @returns {Promise<ForkPlan>}
     */
    async createPlan(base, config) {
        const systemLength = base.indexedLength;
        if (base.view.core.length !== base.view.core.signedLength) {
            throw new Error('Unsigned MSB view.');
        }

        await checkUnsignedTail(base, base.signedLength, systemLength);
        return readForkPlan(base, base.view, config, this.fork, systemLength);
    }

    /**
     * Rebuilds the agreed plan immediately before signing the admin entry.
     *
     * @param {import('autobase')} base
     * @param {import('../../config/config.js').Config} config
     * @param {ForkPlan} plan
     * @param {{address: string, sign(hash: Buffer): Buffer}} wallet
     * @returns {Promise<Buffer>} Domain prefix, plan hash and admin signature.
     */
    async signPlan(base, config, plan, wallet) {
        this._checkPlan(plan);

        const planHash = await hashForkPlan(this.domain, plan);
        const currentPlan = await this.createPlan(base, config);
        const currentHash = await hashForkPlan(this.domain, currentPlan);
        if (
            !b4a.equals(planHash, currentHash) ||
            wallet.address !== plan.admin.address ||
            toHex(base.local.key) !== plan.admin.key ||
            base.local.length + 1 !== plan.admin.length
        ) {
            throw new Error('Fork plan or admin position changed.');
        }

        return b4a.concat([this.prefix, planHash, wallet.sign(planHash)]);
    }

    /**
     * Delegates ordinary batches to the existing contracts. Only the agreed
     * admin entry can trigger a fork at the planned system length.
     *
     * @param {Function} apply Existing handler for ordinary operations.
     * @param {import('../../config/config.js').Config} config
     * @param {ForkPlan} plan
     */
    wrapApply(apply, config, plan) {
        this._checkPlan(plan);
        const { prefix, domain, fork } = this;

        return async (nodes, view, host) => {
            if (!isPlannedAdminEntry(nodes, prefix, plan, host, config)) {
                return apply(nodes, view, host);
            }

            const [node] = nodes;
            const planHash = await hashForkPlan(domain, plan);
            if (!hasValidForkSignature(node.value, prefix, planHash, plan.admin.address)) {
                return apply(nodes, view, host);
            }

            // Autobase replays the triggering writer block on the new system.
            if (toHex(host.system.core.key) !== plan.system.key) return;

            const currentPlan = await readForkPlan(host, view, config, fork, plan.system.length, node.length);
            const currentHash = await hashForkPlan(domain, currentPlan);
            if (!b4a.equals(currentHash, planHash)) {
                return host.interrupt('Fork plan mismatch');
            }

            const accepted = await host.fork(plan.indexers.map(fromHex), {
                key: fromHex(plan.system.key),
                length: plan.system.length
            });
            if (!accepted) {
                return host.interrupt('Autobase refused the agreed fork');
            }
        };
    }

    _checkPlan(plan) {
        if (plan.forkId !== this.fork.id || plan.previousFork !== this.fork.previousFork) {
            throw new Error('Wrong fork plan identity.');
        }
    }
}

function isPlannedAdminEntry(nodes, prefix, plan, host, config) {
    const [node] = nodes;
    const value = node?.value;

    return nodes.length === 1 &&
        b4a.isBuffer(value) &&
        value.length === prefix.length + HASH_BYTE_LENGTH + SIGNATURE_BYTE_LENGTH &&
        b4a.equals(value.subarray(0, prefix.length), prefix) &&
        toHex(node.from.key) === plan.admin.key &&
        node.length === plan.admin.length &&
        toHex(host.key) === plan.bootstrap &&
        config.networkId === plan.networkId;
}

function hasValidForkSignature(value, prefix, planHash, adminAddress) {
    const hash = value.subarray(prefix.length, -SIGNATURE_BYTE_LENGTH);
    if (!b4a.equals(hash, planHash)) return false;

    const signature = value.subarray(-SIGNATURE_BYTE_LENGTH);
    const publicKey = tracCryptoApi.address.decodeSafe(adminAddress);
    return tracCryptoApi.signature.verify(signature, planHash, publicKey);
}

// Field order is part of the signed format shared with the HF001 bridge.
async function hashForkPlan(domain, plan) {
    const { networkId, bootstrap, system, view, indexers, admin } = plan;
    const fields = [
        domain, networkId, bootstrap,
        system.key, system.length, system.hash,
        view.key, view.length, view.hash,
        indexers,
        admin.address, admin.key, admin.length
    ];

    return tracCryptoApi.hash.blake3(b4a.from(JSON.stringify(fields)));
}

async function readForkPlan(host, view, config, fork, systemLength, adminLength) {
    const { system } = host;
    const info = await system.getIndexedInfo(systemLength);
    const indexers = getSettledIndexerKeys(system, info);

    const [viewEntry] = info.views;
    if (
        info.views.length !== 1 ||
        viewEntry.length !== view.core.length ||
        !b4a.equals(viewEntry.key, view.core.key)
    ) {
        throw new Error('MSB view changed since the fork point.');
    }

    const record = await view.get(EntryType.ADMIN);
    const admin = record && adminEntry.decode(record.value, config.addressPrefix);
    if (!admin?.address || !indexers.includes(toHex(admin.wk))) {
        throw new Error('Active admin indexer required.');
    }

    if (fork.checkView) await fork.checkView(view);

    return {
        forkId: fork.id,
        previousFork: fork.previousFork,
        networkId: config.networkId,
        bootstrap: toHex(host.key),
        system: await readCoreAnchor(system.core, systemLength),
        view: await readCoreAnchor(view.core, viewEntry.length),
        indexers,
        admin: {
            address: admin.address,
            key: toHex(admin.wk),
            length: adminLength ?? (await system.get(admin.wk)).length + 1
        }
    };
}

function getSettledIndexerKeys(system, info) {
    const indexers = info.indexers.map(indexer => toHex(indexer.key));
    if (
        indexers.length === 0 ||
        info.pendingIndexers.length ||
        system.pendingIndexers.length ||
        indexers.length !== system.indexers.length ||
        indexers.some((key, index) => key !== toHex(system.indexers[index].key))
    ) {
        throw new Error('Unsettled indexer membership.');
    }

    return indexers;
}

async function readCoreAnchor(core, length) {
    if (!Number.isSafeInteger(length) || length < 1 || length > core.length) {
        throw new Error('Invalid fork length.');
    }

    return {
        key: toHex(core.key),
        length,
        hash: toHex(await core.treeHash(length))
    };
}

async function checkUnsignedTail(base, signedLength, indexedLength) {
    if (signedLength >= indexedLength) return;
    if (!signedLength) throw new Error('Missing signed system prefix.');

    const snapshot = new SystemView(base.core.session(), { checkout: signedLength });
    try {
        await snapshot.ready();
        const range = { gte: signedLength, lt: indexedLength };
        for await (const { info } of SystemView.flushes(base.core.session(), range)) {
            for (const head of info.heads) {
                const signedWriter = await snapshot.get(head.key);
                const start = signedWriter?.length ?? 0;
                if (start >= head.length) continue;

                await checkWriterAcknowledgements(base.store, head.key, start, head.length);
            }
        }
    } finally {
        await snapshot.close();
    }
}

async function checkWriterAcknowledgements(store, key, start, end) {
    const writer = store.get({ key, valueEncoding: messages.OplogMessage });
    try {
        for (let index = start; index < end; index++) {
            const block = await writer.get(index, { wait: false });
            if (!block || block.node.value !== null) {
                throw new Error('Unconfirmed operation at fork boundary.');
            }
        }
    } finally {
        await writer.close();
    }
}
