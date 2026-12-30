import { default as test } from 'brittle';
/**
 * Note: This is not possible to cover tests with when indexer Sequence returns null. Hyperbee is shoting with errors,
 * if someone will try to do it then, this person will hack itself.
 */
async function runStateTests() {
    test.pause();
    await import('./addAdmin/state.apply.addAdmin.test.js');
    await import('./balanceInitialization/state.apply.balanceInitialization.test.js');
    await import('./disableInitialization/state.apply.disableInitialization.test.js');
    await import('./appendWhitelist/state.apply.appendWhitelist.test.js');
    await import('./appendWhitelist/state.apply.appendWhitelist.atomic.test.js');
    await import('./state.apply.failureSafety.test.js');
    await import('./state.apply.preparedOperations.test.js');
    await import('./addWriter/state.apply.addWriter.test.js');
    await import('./removeWriter/state.apply.removeWriter.test.js');
    await import('./addIndexer/state.apply.addIndexer.test.js');
    await import('./removeIndexer/state.apply.removeIndexer.test.js');
    await import('./state.apply.indexerChanges.test.js');
    await import('./state.apply.transactionValidity.test.js');
    await import('./state.apply.validatorPenalty.test.js');
    await import('./banValidator/state.apply.banValidator.test.js');
    await import('./bootstrapDeployment/state.apply.bootstrapDeployment.test.js')
    await import('./txOperation/state.apply.txOperation.test.js');
    await import('./transfer/state.apply.transfer.test.js');
    await import('./transfer/state.apply.protobufFailure.test.js');
    await import('./adminRecovery/state.apply.adminRecovery.test.js');
    await import('./setGenesisEpoch/state.apply.setGenesisEpoch.test.js');
    await import('./setGenesisEpoch/state.apply.mockConsensusGenesis.test.js');
    await import('./setConsensusConfig/state.apply.setConsensusConfig.test.js');
    await import('./setConsensusConfig/state.apply.consensusConfigValidation.test.js');
    await import('./setConsensusConfig/state.apply.consensusTransitions.test.js');
    await import('./setEpoch/state.apply.setEpoch.test.js');
    await import('./setEpoch/state.apply.setEpochApprovals.test.js');
    await import('./setEpoch/state.apply.setEpoch.persistedState.test.js');
    await import('./setEpoch/state.apply.setEpoch.handlerBranches.test.js');
    await import('./setEpoch/state.apply.setEpoch.recovery.test.js');
    await import('./htlcLock/state.apply.htlcLock.test.js');
    await import('./htlcClaim/state.apply.htlcClaim.test.js');
    await import('./htlcRefund/state.apply.htlcRefund.test.js');
    test.resume();
}

await runStateTests();
