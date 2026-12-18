import { default as test } from 'brittle';
import { isBare } from './stateTestUtils.js';

async function runStateTests() {
    test.pause();
    await import('./StateValidationSchema/stateValidationSchema.test.js');
    await import('./StateEventQueue.test.js');
    await import('./api/reads.test.js');
    await import('./api/membership.test.js');
    await import('./api/epochs.test.js');
    await import('./api/writes.test.js');
    await import('./utils/address.test.js');
    await import('./utils/adminEntry.test.js');
    await import('./utils/balance.test.js');
    await import('./utils/escrowEntry.test.js');
    await import('./utils/nodeEntry.test.js');
    await import('./utils/lengthEntry.test.js');
    await import('./utils/roles.test.js');
    await import('./utils/epochProof.test.js');
    await import('./utils/transactionValidity.test.js');
    await import('./ConfirmationWatch.test.js');
    await import('./mockConsensusState.test.js');
    await import('./contracts/htlc/lockAuthorization.test.js');
    // These tests are skipped temoporarily because the mock library sinon does not work with bare.
    // TODO: replace esmock, sinon is actually fine
    await import('./apply/state.apply.test.js');
    if (!isBare()) {
        await import('./stateAdminValidation.test.js');
        await import('./State.test.js');
    }
    test.resume();
}

await runStateTests();
