import { default as test } from 'brittle';

const runtime = globalThis.Bare ?? process;

// An unresolved import can leave the event loop empty. Brittle would otherwise
// report success for just the tests that finished before registration stalled.
function failIncompleteRegistration() {
    console.error('Unit test registration stopped before all suites were loaded.');
    runtime.exitCode = 1;
}

async function runTests() {
    test.pause();
    await import('./index.test.js');
    await import('./codecs/codecs.test.js');
    await import('./config/configModule.test.js');
    await import('./cli/commandHandler.test.js');
    await import('./utils/utils.test.js');
    await import('./messages/messages.test.js');
    await import('./network/protocols/consensus/consensusModule.test.js');
    await import('./consensus/consensusModule.test.js');
    await import('./network/networkModule.test.js')
    await import('./state/stateModule.test.js');
    await import('./hypercore/hypercore.test.js');
    await import('./rpc/handlers.test.js');
    await import('./rpc/htlcApi.test.js');
    await import('./rpc/epochApi.test.js');
    await import('./rpc/consensusConfigApi.test.js');

    test.resume();
}

runtime.once('beforeExit', failIncompleteRegistration);
await runTests();
runtime.off('beforeExit', failIncompleteRegistration);
