import { test } from 'brittle';
import sinon from 'sinon';
import Corestore from 'corestore';
import EventEmitter from 'bare-events';
import b4a from 'b4a';
import tracCryptoApi from 'trac-crypto-api';
import { WalletProvider } from 'trac-wallet';
import { NetworkResultCode, OperationType } from '../../src/utils/constants.js';
import { handleBroadcastTransaction } from '../../rpc/handlers.js';
import { applyStateMessageFactory } from '../../src/messages/state/applyStateMessageFactory.js';
import { $TNK } from '../../src/core/state/utils/balance.js';
import ValidatorMessageOrchestrator from '../../src/core/network/services/ValidatorMessageOrchestrator.js';
import { ValidationError } from '../../src/utils/errors.js';
import { VDF_INTERRUPTED } from '../../src/core/consensus/services/VDFVerifier.js';
import {
    encodeConsensusConfig,
    safeDecodeApplyOperation
} from '../../src/codecs/apply/applyOperationCodec.js';
import { decodeVdfConfig } from '../../src/codecs/consensus/v1/vdfConfigCodec.js';
import { addressToBuffer } from '../../src/core/state/utils/address.js';
import { createMessage } from '../../src/utils/buffer.js';
import { overrideConfig } from '../helpers/config.js';
import { testKeyPair1, testKeyPair2 } from '../fixtures/apply.fixtures.js';
import { errorMessageIncludes } from '../helpers/regexHelper.js';

const isBareRuntime = typeof globalThis.Bare !== 'undefined';

async function loadMainSettlementBus({ files = {}, stateOverrides = {}, sleep = sinon.stub().resolves() } = {}) {
    const { default: esmock } = await import('esmock');
    let stateInstance = null;
    let networkInstance = null;
    let storeInstance = null;

    class CorestoreMock {
        constructor(path) {
            this.path = path;
            this.close = sinon.stub().resolves();
            storeInstance = this;
        }
    }

    class StateMock extends EventEmitter {
        constructor() {
            super();
            this.base = new EventEmitter();
            this.writingKey = b4a.alloc(32, 1);
            this.ready = sinon.stub().resolves();
            this.close = sinon.stub().resolves();
            this.getAdminEntry = sinon.stub().resolves(null);
            this.getNodeEntry = sinon.stub().resolves(null);
            this.getSigned = sinon.stub().resolves(null);
            this.getSignedConsensusConfig = sinon.stub().resolves(null);
            this.requireSignedConsensusConfig = sinon.stub().resolves({
                schemaVersion: 1,
                configData: {
                    difficulty: 55_000_000,
                    discriminantBitSize: 2048,
                }
            });
            this.getCurrentTxv = sinon.stub().resolves(b4a.from('11'.repeat(32), 'hex'));
            this.append = sinon.stub().resolves();
            this.isWritable = sinon.stub().returns(false);
            this.isIndexer = sinon.stub().returns(false);
            this.getUnsignedLength = sinon.stub().returns(0);
            this.getSignedLength = sinon.stub().returns(0);
            Object.assign(this, stateOverrides);
            stateInstance = this;
        }
    }

    class NetworkMock {
        constructor() {
            this.ready = sinon.stub().resolves();
            this.replicate = sinon.stub().resolves();
            this.close = sinon.stub().resolves();
            this.disconnectValidatorPeer = sinon.stub().returns(true);
            networkInstance = this;
        }
    }

    const { MainSettlementBus } = await esmock('../../src/index.js', {
        corestore: CorestoreMock,
        '../../src/core/state/State.js': StateMock,
        '../../src/core/network/Network.js': NetworkMock,
        '../../src/utils/fileUtils.js': {
            default: {
                ensureKeyPathDir: sinon.stub().resolves(),
                ...files,
            },
            verifyWalletPath: sinon.stub().resolves(),
        },
        '../../src/utils/helpers.js': {
            sleep,
            isHexString: (value) => /^[0-9a-fA-F]+$/.test(value),
        },
    });

    return {
        MainSettlementBus,
        get state() {
            return stateInstance;
        },
        get network() {
            return networkInstance;
        },
        get store() {
            return storeInstance;
        },
    };
}

function buildConfig() {
    return {
        storesFullPath: '/tmp/msb-index-test',
        enableInteractiveMode: false,
        enableWallet: false,
        enableRoleRequester: false,
    };
}

function buildGenesisConfig(overrides = {}) {
    return overrideConfig({
        storesDirectory: '/tmp/msb-index-test',
        enableInteractiveMode: false,
        enableRoleRequester: false,
        enableWallet: true,
        ...overrides,
    });
}

async function createWallet(config) {
    return await new WalletProvider(config).fromMnemonic({
        mnemonic: testKeyPair1.mnemonic,
        derivationPath: config.derivationPath
    });
}

function adminEntryFor(wallet, state, overrides = {}) {
    return {
        address: wallet.address,
        wk: state.writingKey,
        ...overrides,
    };
}

function validConsensusConfig() {
    return {
        schemaVersion: 1,
        configData: {
            difficulty: 60_000_000,
            discriminantBitSize: 2048,
        },
    };
}

function validGenesisConsensusConfig(configData = {}) {
    return {
        schemaVersion: 1,
        configData: {
            difficulty: 55_000_000,
            discriminantBitSize: 2048,
            ...configData,
        },
    };
}

if (isBareRuntime) {
    test('MainSettlementBus startup role log coverage is Node-only', t => {
        t.pass('skipped in Bare because esmock depends on node:module');
    });
} else {
    async function setupWhitelistMigration(t) {
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const addresses = [1, 2, 3].map(i => tracCryptoApi.address.encode(config.addressPrefix, b4a.alloc(32, i)));
        const metadata = new Map();
        const errors = sinon.stub(console, 'error');
        const warnings = sinon.stub(console, 'warn');
        t.teardown(() => { errors.restore(); warnings.restore(); });
        const files = {
            readAddressesFromWhitelistFile: sinon.stub().resolves([addresses[0]]),
            getRecordedWhitelistAddresses: sinon.stub().callsFake(async () => new Set()),
            getNextMigrationNumber: sinon.stub().resolves(7),
            createWhitelistEntryFile: sinon.stub().resolves(),
            appendWhitelistAddress: sinon.stub().resolves()
        };
        const loaded = await loadMainSettlementBus({ files });
        const msb = new loaded.MainSettlementBus(config, wallet);
        t.teardown(() => msb.close());
        await msb.ready();
        const { state } = loaded;
        state.getAdminEntry.resolves(adminEntryFor(wallet, state));
        state.getNodeEntryUnsigned = sinon.stub().resolves(null);
        state.isAddressWhitelisted = sinon.stub().resolves(false);
        const blocks = new Map();
        state.base.local = { key: state.writingKey, length: 11, get: async index => blocks.get(index) };
        state.appendWhitelist = sinon.stub().callsFake(async (payload, beforeAppend) => {
            const { local } = state.base;
            await beforeAppend(local.length);
            blocks.set(local.length, { node: { value: payload } });
            return ++local.length;
        });
        state.getWhitelistOutcome = sinon.stub().resolves('confirmed');
        state.base.getUserData = async key => metadata.get(key) ?? null;
        state.base.setUserData = async (key, data) => data === null ? metadata.delete(key) : metadata.set(key, data);
        return { msb, addresses, files, state, metadata, errors, warnings };
    }

    test('Whitelist skips invalid rows, reports preflight reasons and continues', async t => {
        const { msb, addresses: [first, second, third], files, state, errors } = await setupWhitelistMigration(t);
        files.readAddressesFromWhitelistFile.resolves([first, 'bad-address', second, third]);
        state.appendWhitelist.onSecondCall().rejects(new ValidationError('The admin account cannot pay the fee.'));

        await msb.handleWhitelistOperations();
        t.ok(files.createWhitelistEntryFile.calledOnceWith([], 7));
        t.alike(files.appendWhitelistAddress.args.map(([address]) => address), [first, third]);
        t.ok(errors.calledWithMatch('bad-address'));
        t.ok(errors.calledWithMatch(`${second}. The admin account cannot pay the fee.`));
        t.is(state.getCurrentTxv.callCount, 3);
        t.ok(state.getWhitelistOutcome.firstCall.calledBefore(files.appendWhitelistAddress.firstCall));
        t.ok(state.append.notCalled);
    });

    test('Whitelist retries a signed rejection and skips an already confirmed address on rerun', async t => {
        const { msb, addresses: [first, second], files, state, errors, metadata } = await setupWhitelistMigration(t);
        files.readAddressesFromWhitelistFile.resolves([first, second]);
        state.getWhitelistOutcome.onFirstCall().resolves('rejected');
        await msb.handleWhitelistOperations();
        t.ok(errors.calledWithMatch(first));
        t.ok(files.appendWhitelistAddress.calledOnceWith(second, 7));
        t.is(metadata.size, 0);

        state.isAddressWhitelisted.withArgs(second).resolves(true);
        files.getRecordedWhitelistAddresses.resolves(new Set([second]));
        files.getNextMigrationNumber.resolves(8);
        await msb.handleWhitelistOperations();
        t.is(state.appendWhitelist.callCount, 3);
        t.ok(files.appendWhitelistAddress.secondCall.calledWith(first, 8));
        t.is(files.appendWhitelistAddress.callCount, 2);
    });

    test('Whitelist reconciles pending transactions on rerun without another append', async t => {
        const { msb, addresses: [address], files, state, metadata, warnings } = await setupWhitelistMigration(t);
        state.getWhitelistOutcome.resolves('pending');
        await msb.handleWhitelistOperations();
        const txHash = safeDecodeApplyOperation(state.appendWhitelist.firstCall.args[0]).aco.tx.toString('hex');
        t.ok(warnings.calledWithMatch(address));
        t.ok(files.appendWhitelistAddress.notCalled);
        t.is(metadata.size, 1);
        const receipt = { writerKey: state.writingKey.toString('hex'), writerLength: 12, txHash, migrationNumber: 7 };
        t.alike(state.getWhitelistOutcome.firstCall.args[0], receipt);

        state.getWhitelistOutcome.resolves('confirmed');
        await msb.handleWhitelistOperations();
        t.alike(state.getWhitelistOutcome.lastCall.args[0], receipt);
        t.ok(files.appendWhitelistAddress.calledOnceWith(address, 7));
        t.ok(state.appendWhitelist.calledOnce);
        t.ok(files.createWhitelistEntryFile.calledOnce);
        t.is(metadata.size, 0);
    });

    test('Whitelist keeps its pending record when the writer block is unavailable', async t => {
        const { msb, files, state, metadata } = await setupWhitelistMigration(t);
        state.getWhitelistOutcome.resolves('pending');
        await msb.handleWhitelistOperations();
        state.base.local.get = sinon.stub().resolves(null);
        await t.exception(() => msb.handleWhitelistOperations(), /Missing local writer block/);
        t.is(metadata.size, 1);
        t.ok(state.appendWhitelist.calledOnce);
        t.ok(files.appendWhitelistAddress.notCalled);
    });

    test('A legacy whitelist CSV row cannot block a retry or create a duplicate record', async t => {
        const { msb, addresses: [address], files, state } = await setupWhitelistMigration(t);
        files.getRecordedWhitelistAddresses.resolves(new Set([address]));
        await msb.handleWhitelistOperations();
        t.ok(state.appendWhitelist.calledOnce);
        t.ok(state.getWhitelistOutcome.calledOnce);
        t.ok(files.appendWhitelistAddress.notCalled);
    });

    test('Whitelist aborts on a journal error and recovers without resubmitting', async t => {
        const { msb, addresses: [first, second], files, state, metadata } = await setupWhitelistMigration(t);
        files.readAddressesFromWhitelistFile.resolves([first, second]);
        files.appendWhitelistAddress.onFirstCall().rejects(new Error('disk full'));
        await t.exception(() => msb.handleWhitelistOperations(), /disk full/);
        t.ok(state.appendWhitelist.calledOnce);
        t.is(metadata.size, 1);
        files.readAddressesFromWhitelistFile.resolves([first]);
        await msb.handleWhitelistOperations();
        t.is(metadata.size, 0);
        t.ok(files.appendWhitelistAddress.secondCall.calledWith(first, 7));
        t.ok(state.appendWhitelist.calledOnce);
    });

    test('MainSettlementBus releases the store after a missing checkpoint aborts startup', async t => {
        const { default: esmock } = await import('esmock');
        const { loadRelease } = await import('../helpers/hardfork.js');
        const config = overrideConfig({ storesDirectory: await t.tmp(), enableWallet: false });
        const State = await loadRelease(config, [{ id: 1, previousFork: null, name: 'first', checkpoint: null }]);
        const { MainSettlementBus } = await esmock('../../src/index.js', {
            '../../src/core/state/State.js': { default: State },
        });

        const msb = new MainSettlementBus(config);
        await t.exception(() => msb.ready(), /Missing signed hardfork checkpoint for HF1/);
        await msb.close();

        const reopened = new Corestore(config.storesFullPath);
        t.teardown(() => reopened.close());
        await reopened.ready();
        t.ok(reopened.opened, 'another store can open the same directory in this process');
    });

    test('MainSettlementBus preserves the startup error and releases the store if State.close fails', async t => {
        const failure = new Error('Admin lookup failed');
        const loaded = await loadMainSettlementBus({ stateOverrides: {
            getAdminEntry: sinon.stub().rejects(failure),
            close: sinon.stub().rejects(new Error('State cleanup failed')),
        } });
        const log = sinon.stub(console, 'error');
        t.teardown(() => log.restore());
        const msb = new loaded.MainSettlementBus(buildConfig());
        t.is(await msb.ready().catch(error => error), failure);
        await msb.close();
        t.ok(loaded.network.close.calledOnce);
        t.ok(loaded.state.close.calledOnce);
        t.ok(loaded.store.close.calledOnce);
        t.ok(log.calledOnce);
    });

    test('MainSettlementBus waits for VDF recovery during replay before opening the network', async t => {
        let interrupted;
        const loaded = await loadMainSettlementBus({
            stateOverrides: {
                async ready() {
                    if (interrupted) return;
                    interrupted = this;
                    this.base.emit('interrupt', VDF_INTERRUPTED);
                }
            }
        });
        const msb = new loaded.MainSettlementBus(buildConfig());
        t.teardown(() => msb.close());
        await msb.ready();
        t.ok(interrupted.close.calledOnce);
        t.absent(interrupted.getAdminEntry.called, 'no role setup against interrupted state');
        t.not(msb.state, interrupted);
        t.ok(msb.state.getAdminEntry.calledOnce);
        t.ok(msb.network.ready.calledOnce);
        t.absent(msb.state.append.called, 'no operation resubmitted');
    });

    test('MainSettlementBus caps the delay for repeated VDF interruptions and resets it after a quiet minute', async t => {
        const interrupted = [];
        const delays = [];
        let time = Date.now();
        let seconds = 0;
        const loaded = await loadMainSettlementBus({
            async sleep(ms) {
                time += ms;
                if (ms === 1000) seconds++;
            },
            stateOverrides: {
                async ready() {
                    if (interrupted.length) delays.push(seconds);
                    seconds = 0;
                    if (interrupted.length === 8) return;
                    if (interrupted.length === 7) time += 60_000;
                    interrupted.push(this);
                    this.base.emit('interrupt', VDF_INTERRUPTED);
                }
            }
        });
        const now = sinon.stub(Date, 'now').callsFake(() => time);
        t.teardown(() => now.restore(), { force: true });
        const msb = new loaded.MainSettlementBus(buildConfig());
        t.teardown(() => msb.close());
        await msb.ready();
        t.alike(delays, [1, 2, 4, 8, 16, 30, 30, 1]);
        t.ok(interrupted.every(state => state.close.calledOnce && !state.base.listenerCount('interrupt')));
        t.ok(interrupted.every(state => !state.append.called && !state.getAdminEntry.called));
        t.ok(msb.network.ready.calledOnce);
        t.ok(msb.state.getAdminEntry.calledOnce);
    });

    test('MainSettlementBus stops a pending VDF recovery when closed during backoff', async t => {
        const sleeping = Promise.withResolvers();
        const resume = Promise.withResolvers();
        const loaded = await loadMainSettlementBus({
            async sleep(ms) {
                if (ms !== 1000) return;
                sleeping.resolve();
                await resume.promise;
            }
        });
        const msb = new loaded.MainSettlementBus(buildConfig());
        await msb.ready();
        const { state, network, store } = loaded;
        state.base.emit('interrupt', VDF_INTERRUPTED);
        await sleeping.promise;
        const closing = msb.close();
        resume.resolve();
        await closing;
        t.ok(state.close.calledOnce && network.close.calledOnce && store.close.calledOnce);
        t.is(loaded.store, store, 'no replacement store is opened during shutdown');
        t.is(msb.state, state);
    });

    test('MainSettlementBus closes both stores when the replacement state fails to open', async t => {
        const failure = new Error('Replay failed to open storage');
        const ready = sinon.stub().resolves();
        ready.onSecondCall().rejects(failure);
        const loaded = await loadMainSettlementBus({ stateOverrides: { ready } });
        const log = sinon.stub(console, 'error');
        t.teardown(() => log.restore());
        const msb = new loaded.MainSettlementBus(buildConfig());
        await msb.ready();
        const { state, network, store } = loaded;
        const closed = new Promise(resolve => msb.once('close', resolve));
        state.base.emit('interrupt', VDF_INTERRUPTED);
        await closed;
        t.ok(log.calledWith('Unable to reopen MSB after VDF interruption', failure));
        t.ok(state.close.calledOnce && network.close.calledOnce && store.close.calledOnce);
        t.not(loaded.store, store);
        t.ok(loaded.state.close.calledOnce && loaded.store.close.calledOnce);
        t.is(loaded.state.base.listenerCount('interrupt'), 0);
        t.is(loaded.network, network, 'no network starts for a failed state');
    });

    for (const phase of ['initial', 'replacement']) {
        test(`MSB cancels pending verification during ${phase} startup before waiting for readiness`, async t => {
            const entered = Promise.withResolvers();
            const gate = Promise.withResolvers();
            let starts = 0;
            const loaded = await loadMainSettlementBus({
                stateOverrides: {
                    async ready() {
                        starts++;
                        if (phase === 'replacement' && starts === 1) return;
                        this.closeVdfVerifiers = sinon.stub().callsFake(async () => { gate.resolve(); });
                        entered.resolve(this);
                        await gate.promise;
                    }
                }
            });
            const msb = new loaded.MainSettlementBus(buildConfig());
            const opening = msb.ready();
            if (phase === 'replacement') {
                await opening;
                msb.state.base.emit('interrupt', VDF_INTERRUPTED);
            }
            const pending = await entered.promise;
            const previousNetwork = loaded.network;
            const closing = msb.close();
            t.is(msb.close(), closing, 'repeated close shares the same shutdown');
            await new Promise(resolve => setImmediate(resolve));
            const cancelledBeforeReady = pending.closeVdfVerifiers.called;
            gate.resolve(); // keep a regression from hanging the suite
            await Promise.all([opening, closing]);
            t.ok(cancelledBeforeReady, 'verification was cancelled without waiting for ready()');
            t.is(loaded.network, previousNetwork, 'shutdown prevents a new network from starting');
            t.absent(pending.getAdminEntry.called, 'no role setup starts during shutdown');
            t.ok(pending.close.calledOnce && loaded.store.close.calledOnce);
            t.is(pending.base.listenerCount('interrupt'), 0);
        });
    }

    test('MainSettlementBus ignores unrelated interrupts and gives shutdown priority over recovery', async t => {
        const loaded = await loadMainSettlementBus();
        const msb = new loaded.MainSettlementBus(buildConfig());
        await msb.ready();
        const { state, network, store } = loaded;
        state.base.emit('interrupt', 'unrelated');
        await new Promise(resolve => setImmediate(resolve));
        t.absent(state.close.called);
        state.base.emit('interrupt', VDF_INTERRUPTED);
        await msb.close();
        t.is(msb.state, state);
        t.ok(state.close.calledOnce && network.close.calledOnce && store.close.calledOnce);
        t.is(state.base.listenerCount('interrupt'), 0);
    });

    test('MainSettlementBus logs local autobase role status', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const msb = new loaded.MainSettlementBus(buildConfig());

        await msb.ready();

        t.ok(consoleLog.calledWith("isIndexer: false"));
        t.ok(consoleLog.calledWith("isWriter: false"));

        await msb.close();
    });

    test('/stats reports the active writer count on a network without a legacy writer index', async t => {
        const loaded = await loadMainSettlementBus();
        const msb = new loaded.MainSettlementBus(buildConfig());
        const log = sinon.stub(console, 'log');
        t.teardown(async () => {
            log.restore();
            await msb.close();
        });
        await msb.ready();
        const { state } = loaded;
        state.getActiveWriterCount = sinon.stub().resolves(3);
        state.base.view = { core: { length: 10, signedLength: 10, treeHash: async () => b4a.alloc(32) } };
        state.base.system = { core: { length: 12, treeHash: async () => b4a.alloc(32) } };

        await msb.verifyDag();

        t.ok(state.getActiveWriterCount.calledOnceWithExactly());
        t.ok(log.calledWith('Active Writers (including admin, excluding other indexers):', 3));
    });

    test('MainSettlementBus reports replication stalls and stops its guard on close', async t => {
        const loaded = await loadMainSettlementBus();
        // Keep nextTick and the runner's timers native; the guard only uses Date and intervals.
        // Preserve wall-clock time for fixtures that may be imported while this test runs.
        const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date', 'setInterval', 'clearInterval'] });
        const consoleLog = sinon.stub(console, 'log');
        const msb = new loaded.MainSettlementBus({ ...buildConfig(), replicationStallTimeout: 15_000 });
        t.teardown(async () => {
            await msb.close();
            consoleLog.restore();
            clock.restore();
        });
        await msb.ready();

        const destroy = sinon.spy();
        const refresh = sinon.stub().resolves();
        loaded.network.swarm = {
            connections: new Set([{ destroy }]),
            status: () => ({ refresh }),
        };
        loaded.state.base.core = { length: 5, core: { state: { length: 8 } } };
        loaded.state.base.view = { core: { signedLength: 12 } };

        t.is(msb.replicationStatus().connections, 1);
        await clock.tickAsync(15_000);
        t.is(msb.replicationStatus().stall.state, 'behind');
        await clock.tickAsync(15_000);
        t.is(msb.replicationStatus().stall.state, 'stalled');
        t.is(msb.replicationStatus().stall.reconnects, 1);
        t.ok(destroy.calledOnce);
        t.ok(refresh.calledOnce);

        await msb.close();
        await clock.tickAsync(600_000);
        t.is(clock.countTimers(), 0, 'guard timer is released');
        t.ok(destroy.calledOnce, 'closed MSB no longer reconnects');
    });

    test('MainSettlementBus rejects checksum-invalid transfer recipients before submission', async t => {
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const loaded = await loadMainSettlementBus();
        const msb = new loaded.MainSettlementBus(config, wallet);

        for (const address of [
            'trac1wyu9uw02wmefzt63c36wa0fgc2xn99x5hw46w4frl7jd6mqw2f5q57tt90',
            'trac1jsmnrdn258ndcy2s06xntd43e80d79ly943qsa0pel45gk346ruggpxmzx'
        ]) {
            t.ok(tracCryptoApi.address.isValid(address), 'address passes the format-only check');
            t.absent(tracCryptoApi.address.canDecode(address), 'address has an invalid checksum');
            await t.exception(
                () => msb.prepareTransferOperation(address, '1'),
                errorMessageIncludes('Invalid recipient address')
            );
        }
    });

    test('MainSettlementBus rejects checksum-invalid addresses in admin operations', async t => {
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const loaded = await loadMainSettlementBus();
        const msb = new loaded.MainSettlementBus(config, wallet);
        const invalid = 'trac1wyu9uw02wmefzt63c36wa0fgc2xn99x5hw46w4frl7jd6mqw2f5q57tt90';

        await msb.ready();
        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getNodeEntry.resetHistory();

        await t.exception(
            () => msb.updateWriterToIndexerRole(invalid, true),
            errorMessageIncludes('invalid address')
        );
        await t.exception(
            () => msb.banValidator(invalid),
            errorMessageIncludes('invalid address')
        );
        t.ok(loaded.state.getNodeEntry.notCalled, 'invalid address is rejected before a state lookup');

        await msb.close();
    });

    test('MainSettlementBus appends genesis epoch initialization with generic consensus config', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const txValidity = b4a.from('aa'.repeat(32), 'hex');
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getSigned.resolves(null);
        loaded.state.getCurrentTxv.resolves(txValidity);

        await msb.handleEpochGenesisInitialization(validGenesisConsensusConfig());

        t.ok(loaded.state.getSignedConsensusConfig.calledOnce);
        t.ok(loaded.state.getCurrentTxv.calledOnce);
        t.ok(loaded.state.append.calledOnce);

        const encodedPayload = loaded.state.append.firstCall.args[0];
        const decoded = safeDecodeApplyOperation(encodedPayload);

        t.is(decoded.type, OperationType.SET_GENESIS_EPOCH);
        t.ok(b4a.equals(decoded.address, addressToBuffer(wallet.address, config.addressPrefix)));
        t.ok(b4a.equals(decoded.cco.txv, txValidity));
        t.is(decoded.cco.cc.sv.readUInt8(0), 1);

        const decodedVdfConfig = decodeVdfConfig(decoded.cco.cc.cd);
        t.is(decodedVdfConfig.difficulty.readUInt32BE(0), 55_000_000);
        t.is(decodedVdfConfig.discriminantBitSize.readUInt16BE(0), 2048);

        const encodedConsensusConfig = encodeConsensusConfig(decoded.cco.cc);
        const message = createMessage(
            config.networkId,
            decoded.cco.txv,
            encodedConsensusConfig,
            decoded.cco.in,
            OperationType.SET_GENESIS_EPOCH
        );
        const expectedHash = await tracCryptoApi.hash.blake3(message);
        t.ok(b4a.equals(decoded.cco.tx, expectedHash));

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization when wallet is disabled', async t => {
        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig({ enableWallet: false });
        const msb = new loaded.MainSettlementBus(config);

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('wallet is not enabled')
        );
    });

    test('MainSettlementBus rejects genesis epoch initialization when admin is missing', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(null);

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('admin has not been initialized')
        );

        t.ok(loaded.state.getSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization when wallet is missing', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const msb = new loaded.MainSettlementBus(config);

        await msb.ready();

        loaded.state.getAdminEntry.resolves({ address: 'admin-address' });

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('wallet is not initialized')
        );

        t.ok(loaded.state.getSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization for non-admin wallet', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state, {
            address: 'different-admin-address',
        }));

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('you are not the admin')
        );

        t.ok(loaded.state.getSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization when admin writing key mismatches', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state, {
            wk: b4a.alloc(32, 2),
        }));

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('you are not the admin')
        );

        t.ok(loaded.state.getSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization when VDF difficulty is not positive', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getSignedConsensusConfig.resolves(null);

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig({difficulty: 0})),
            errorMessageIncludes('VDF difficulty must be a positive unsigned 32-bit integer.')
        );

        t.ok(loaded.state.getCurrentTxv.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization with an unsupported VDF discriminant bit size', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getSignedConsensusConfig.resolves(null);

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig({discriminantBitSize: 0})),
            errorMessageIncludes('VDF discriminant bit size must be one of: 1024, 2048, 4096.')
        );

        t.ok(loaded.state.getCurrentTxv.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects invalid generic genesis config before submission', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getSignedConsensusConfig.resolves(null);

        const invalidConfigs = [
            null,
            [],
            'config',
            {},
            { schemaVersion: 1 },
            { configData: {} },
            { schemaVersion: 1, configData: {}, extra: true },
            { schemaVersion: '1', configData: {} },
            { schemaVersion: 0, configData: {} },
            { schemaVersion: 256, configData: {} },
            { schemaVersion: 2, configData: {} },
        ];

        for (const invalidConfig of invalidConfigs) {
            await t.exception(() => msb.handleEpochGenesisInitialization(invalidConfig));
        }

        t.ok(loaded.state.getCurrentTxv.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects genesis epoch initialization when consensus config already exists', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getSignedConsensusConfig.resolves({
            schemaVersion: 1,
            configData: {
                difficulty: 16_843_009,
                discriminantBitSize: 257,
            }
        });

        await t.exception(
            () => msb.handleEpochGenesisInitialization(validGenesisConsensusConfig()),
            errorMessageIncludes('consensus config already exists')
        );

        t.ok(loaded.state.append.notCalled);
        t.ok(loaded.state.getCurrentTxv.notCalled);

        await msb.close();
    });

    test('MainSettlementBus appends a generic version-1 consensus config operation', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const txValidity = b4a.from('bb'.repeat(32), 'hex');
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));
        loaded.state.getCurrentTxv.resolves(txValidity);

        await msb.handleSetConsensusConfig(validConsensusConfig());

        t.ok(loaded.state.requireSignedConsensusConfig.notCalled);
        t.ok(loaded.state.getCurrentTxv.calledOnce);
        t.ok(loaded.state.append.calledOnce);

        const encodedPayload = loaded.state.append.firstCall.args[0];
        const decoded = safeDecodeApplyOperation(encodedPayload);

        t.is(decoded.type, OperationType.SET_CONSENSUS_CONFIG);
        t.ok(b4a.equals(decoded.address, addressToBuffer(wallet.address, config.addressPrefix)));
        t.ok(b4a.equals(decoded.cco.txv, txValidity));
        t.is(decoded.cco.cc.sv.readUInt8(0), 1);

        const decodedVdfConfig = decodeVdfConfig(decoded.cco.cc.cd);
        t.is(decodedVdfConfig.difficulty.readUInt32BE(0), 60_000_000);
        t.is(decodedVdfConfig.discriminantBitSize.readUInt16BE(0), 2048);

        const encodedConsensusConfig = encodeConsensusConfig(decoded.cco.cc);
        const message = createMessage(
            config.networkId,
            decoded.cco.txv,
            encodedConsensusConfig,
            decoded.cco.in,
            OperationType.SET_CONSENSUS_CONFIG
        );
        const expectedHash = await tracCryptoApi.hash.blake3(message);
        t.ok(b4a.equals(decoded.cco.tx, expectedHash));

        await msb.close();
    });

    test('MainSettlementBus rejects setting consensus config when wallet is disabled', async t => {
        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig({ enableWallet: false });
        const msb = new loaded.MainSettlementBus(config);

        await t.exception(
            () => msb.handleSetConsensusConfig(validConsensusConfig()),
            errorMessageIncludes('wallet is not enabled')
        );
    });

    test('MainSettlementBus rejects setting consensus config when admin is missing', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(null);

        await t.exception(
            () => msb.handleSetConsensusConfig(validConsensusConfig()),
            errorMessageIncludes('admin has not been initialized')
        );

        t.ok(loaded.state.requireSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects setting consensus config for non-admin wallet', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state, {
            address: 'different-admin-address',
        }));

        await t.exception(
            () => msb.handleSetConsensusConfig(validConsensusConfig()),
            errorMessageIncludes('you are not the admin')
        );

        t.ok(loaded.state.requireSignedConsensusConfig.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects invalid generic consensus config input before submission', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));

        const invalidConfigs = [
            null,
            [],
            'config',
            {},
            { schemaVersion: 1 },
            { configData: {} },
            { schemaVersion: 1, configData: {}, extra: true },
            { schemaVersion: '1', configData: {} },
            { schemaVersion: 0, configData: {} },
            { schemaVersion: 256, configData: {} },
            { schemaVersion: 2, configData: {} },
        ];

        for (const invalidConfig of invalidConfigs) {
            await t.exception(() => msb.handleSetConsensusConfig(invalidConfig));
        }

        t.ok(loaded.state.requireSignedConsensusConfig.notCalled);
        t.ok(loaded.state.getCurrentTxv.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    test('MainSettlementBus rejects invalid schema-version-1 configData before submission', async t => {
        const consoleLog = sinon.stub(console, 'log');
        t.teardown(() => consoleLog.restore());

        const loaded = await loadMainSettlementBus();
        const config = buildGenesisConfig();
        const wallet = await createWallet(config);
        const msb = new loaded.MainSettlementBus(config, wallet);

        await msb.ready();

        loaded.state.getAdminEntry.resolves(adminEntryFor(wallet, loaded.state));

        const invalidConfigData = [
            null,
            [],
            'config',
            {},
            { difficulty: 60_000_000 },
            { discriminantBitSize: 2048 },
            { difficulty: 60_000_000, discriminantBitSize: 2048, extra: true },
            { difficulty: '60000000', discriminantBitSize: 2048 },
            { difficulty: 1.5, discriminantBitSize: 2048 },
            { difficulty: 0, discriminantBitSize: 2048 },
            { difficulty: -1, discriminantBitSize: 2048 },
            { difficulty: 0x100000000, discriminantBitSize: 2048 },
            { difficulty: 60_000_000, discriminantBitSize: '2048' },
            { difficulty: 60_000_000, discriminantBitSize: 1.5 },
            { difficulty: 60_000_000, discriminantBitSize: 0 },
            { difficulty: 60_000_000, discriminantBitSize: -1 },
            { difficulty: 60_000_000, discriminantBitSize: 1025 },
            { difficulty: 60_000_000, discriminantBitSize: 0x10000 },
        ];

        for (const configData of invalidConfigData) {
            await t.exception(() => msb.handleSetConsensusConfig({
                schemaVersion: 1,
                configData,
            }));
        }

        t.ok(loaded.state.requireSignedConsensusConfig.notCalled);
        t.ok(loaded.state.getCurrentTxv.notCalled);
        t.ok(loaded.state.append.notCalled);

        await msb.close();
    });

    function postBroadcast(msbInstance, request) {
        return new Promise(resolve => {
            const req = new EventEmitter();
            handleBroadcastTransaction({ req, msbInstance, respond: (status, body) => resolve({ status, body }) });
            const payload = b4a.toString(b4a.from(JSON.stringify(request)), 'base64');
            req.emit('data', b4a.from(JSON.stringify({ payload })));
            req.emit('end');
        });
    }

    test('RPC | only locally confirmed TXV expiry returns HTTP 400', async t => {
        const config = overrideConfig({ enableRoleRequester: false, enableWallet: false, replicationStallTimeout: 0 });
        const sender = await createWallet(config);
        const validator = await new WalletProvider(config).generate({ derivationPath: config.derivationPath });
        const fixture = await loadMainSettlementBus();
        const bus = new fixture.MainSettlementBus(config);
        t.teardown(() => bus.close());
        await bus.ready();

        const old = b4a.alloc(32, 22);
        const current = b4a.alloc(32, 33);
        const tx = await applyStateMessageFactory(sender, config).buildPartialTransactionOperationMessage(
            sender.address, b4a.alloc(32, 77), old, b4a.alloc(32, 44), b4a.alloc(32, 55), config.bootstrap, 'json'
        );
        const transfer = await applyStateMessageFactory(sender, config).buildPartialTransferOperationMessage(
            sender.address, validator.address, $TNK(1n), old, 'json'
        );
        const session = { preferredProtocol: 'v1', supportedProtocols: { V1: 'v1', LEGACY: 'legacy' } };
        const manager = {
            connectedPeers: () => [validator.publicKey.toString('hex')],
            getConnection: () => ({ protocolSessions: { validator: session } }),
            sendSingleMessage: sinon.stub().resolves(NetworkResultCode.RESULT_CODE_TX_EXPIRED),
            incrementSentCount: sinon.spy(),
            getSentCount: () => 1,
            remove: sinon.spy(),
        };
        Object.assign(fixture.state, {
            get: async () => null,
            getTxvWindow: async () => ({ current, previous: null }),
            isValidatorAddress: async () => true,
            getNodeEntryUnsigned: async () => ({ balance: $TNK(100n) }),
        });
        fixture.network.validatorMessageOrchestrator = new ValidatorMessageOrchestrator(
            manager, fixture.state, config, sender
        );

        const expired = { status: 400, body: { error: 'Transaction has expired.' } };
        t.alike(await postBroadcast(bus, transfer), expired, 'local TRANSFER as control');
        t.alike(await postBroadcast(bus, tx), expired, 'local TX');
        const invalid = { ...tx, txo: { ...tx.txo, is: '00'.repeat(64) } };
        t.alike(await postBroadcast(bus, invalid), {
            status: 400, body: { error: 'Invalid transaction payload.' }
        }, 'other TX validation failures retain the previous response');
        t.ok(manager.sendSingleMessage.notCalled);

        // The signed transfer is still in the local window, but no other validator is connected.
        fixture.state.getTxvWindow = async () => ({ current, previous: old });
        const mismatch = await postBroadcast(bus, transfer);
        t.is(mismatch.status, 503);
        t.ok(mismatch.body.error.includes('Retry after synchronization.'));
        t.ok(manager.sendSingleMessage.calledOnce, 'no retry to the same validator');

        // The window can also advance locally while waiting for the remote response.
        fixture.state.getTxvWindow = sinon.stub()
            .onFirstCall().resolves({ current, previous: old })
            .onSecondCall().resolves({ current: b4a.alloc(32, 44), previous: current });
        t.alike(await postBroadcast(bus, transfer), expired, 'local recheck confirms the remote expiry');
        t.ok(manager.sendSingleMessage.calledTwice, 'a new submission can use the validator again');

        // A single POST succeeds when a second validator recognizes the current TXV.
        const fresh = await applyStateMessageFactory(sender, config).buildPartialTransferOperationMessage(
            sender.address, validator.address, $TNK(1n), current, 'json'
        );
        fixture.state.getTxvWindow = async () => ({ current, previous: old });
        fixture.state.waitForUnsigned = sinon.stub().resolves(true);
        manager.connectedPeers = () => [validator.publicKey.toString('hex'), testKeyPair2.publicKey];
        manager.sendSingleMessage.resetHistory();
        manager.sendSingleMessage.onSecondCall().resolves(NetworkResultCode.RESULT_CODE_OK);
        const accepted = await postBroadcast(bus, fresh);
        t.is(accepted.status, 200);
        t.is(accepted.body.result.tx, fresh.tro.tx);
        t.ok(manager.sendSingleMessage.calledTwice);
        t.not(manager.sendSingleMessage.firstCall.args[1], manager.sendSingleMessage.secondCall.args[1]);
        t.ok(manager.remove.notCalled, 'the validator stays in the pool');
    });
}
