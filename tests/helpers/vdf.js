import sinon from 'sinon';

export async function trackVdfProcesses(t) {
    const {ChildProcess} = typeof globalThis.Bare === 'undefined'
        ? await import('node:child_process') : await import('bare-subprocess');
    const watch = sinon.spy(ChildProcess.prototype, 'once');
    t.teardown(() => watch.restore());
    return () => watch.getCalls().filter(call => call.args[0] === 'exit').map(call => call.thisValue);
}

// Bare does not track Emscripten's asynchronous WASM initialization as an
// active handle. Keep Brittle alive even when this test loads VDF first.
export function keepBareAliveForVdf(t) {
    if (typeof globalThis.Bare === 'undefined') return;

    const interval = setInterval(() => {}, 100);
    t.teardown(() => clearInterval(interval));
}

// Load the real Node entry point with a private WASM instance so a simulated
// trap cannot break the verifier shared by the rest of the test suite.
export async function loadIsolatedVdf() {
    const {createRequire} = await import('node:module');
    const require = createRequire(import.meta.url);
    const entry = require.resolve('@tracsystems/trac-vdf');
    const factory = require.resolve('@tracsystems/trac-vdf/dist/wasm/internal/vdf-wasm.js');
    const createWasm = require(factory);
    const original = require.cache[entry];
    const wasm = {current: null};

    // Restore both cache entries synchronously, before any other test can run.
    try {
        delete require.cache[entry];
        require.cache[factory].exports = async options => {
            wasm.current = await createWasm(options);
            return wasm.current;
        };
        return {vdf: require(entry), wasm};
    } finally {
        require.cache[factory].exports = createWasm;
        if (original) require.cache[entry] = original;
        else delete require.cache[entry];
    }
}
