import b4a from 'b4a';
import PQueue from 'p-queue';
import sinon from 'sinon';
import { stateApi } from '../../../../src/core/state/api/StateApi.js';

const StateApi = stateApi(class {});

function reader(entries) {
    return sinon.spy(async key => entries.has(key) ? { value: entries.get(key) } : null);
}

function snapshot(entries) {
    return { get: reader(new Map(entries)), close: sinon.stub().resolves() };
}

// Keep the signed checkout separate from live reads, including pending role changes.
export function createStateApi() {
    const signed = new Map();
    const unsigned = new Map();
    const view = {
        core: { signedLength: 7, length: 10 },
        get: reader(unsigned),
        checkout: sinon.spy(() => snapshot(signed)),
        snapshot: sinon.spy(() => snapshot(unsigned)),
    };
    const base = {
        view,
        writable: true,
        isIndexer: false,
        local: { key: b4a.alloc(32, 1), length: 0 },
        system: { core: { length: 1 }, indexers: [], list: () => [] },
        update: sinon.stub().resolves(),
    };
    const state = new StateApi();
    state._base = base;
    state._config = { addressPrefix: 'trac', maxWritersForAdminIndexerConnection: 2 };
    state._txvActivationEpoch = b4a.alloc(8);
    state._activeWriterCountCache = new Map();
    state._writeQueue = new PQueue({ concurrency: 1 });
    state.writingKey = base.local.key;
    return { state, base, view, signed, unsigned };
}
