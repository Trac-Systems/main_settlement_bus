import test from 'brittle';
import sinon from 'sinon';
import { WalletProvider } from 'trac-wallet';
import V1EpochProofProposalRequest from '../../../../src/core/network/protocols/consensus/v1/validators/V1EpochProofProposalRequest.js';
import { EpochStateMachine } from '../../../../src/core/consensus/services/EpochStateMachine.js';
import { $TNK } from '../../../../src/core/state/utils/balance.js';
import { ConsensusResultCode, CustomEventType, EntryType } from '../../../../src/utils/constants.js';
import { buildSetConsensusConfigPayload } from '../../../unit/state/apply/setConsensusConfig/setConsensusConfigScenarioHelpers.js';
import { createConsensusNetwork, VDF_DISCRIMINANT_BITS, waitFor } from '../helpers/consensusNetwork.js';
import { assertSignedEpoch } from '../helpers/epochAssertions.js';

// Commit a real transaction after the peer reads the parent epoch from a pinned view.
async function requestApprovalDuringUpdates(t, update) {
    const network = await createConsensusNetwork(t, { indexerCount: 3, nodeCount: 3 });
    const { proposer, nodes } = network;
    const peer = nodes[1];
    const { state } = peer;
    // Keep the three-indexer quorum and require the affected peer's signature.
    const approvers = sinon.stub(proposer.operations, 'getProofApprovers').returns([{ key: state.writingKey }]);
    const verify = sinon.spy(state, 'verifyProposalVdf');
    const view = state.base.view;
    const checkout = view.checkout.bind(view);
    let reads = 0;
    const sessions = sinon.stub(view, 'checkout').callsFake((...args) => {
        const session = checkout(...args);
        if (!verify.called) return session;
        const get = session.get.bind(session);
        session.get = async (key, options) => {
            const result = await get(key, options);
            if (key === EntryType.EPOCH_CURRENT && ++reads <= 2) await update(network, state, reads);
            return result;
        };
        return session;
    });
    t.teardown(() => { sessions.restore(); verify.restore(); approvers.restore(); });
    const reply = network.deferred();
    proposer.state.once(CustomEventType.EPOCH_PROPOSAL_APPROVAL_SUCCESS, reply.resolve);
    proposer.state.once(CustomEventType.EPOCH_PROPOSAL_APPROVAL_FAILURE, reply.resolve);
    const round = network.startRound();
    const response = await reply.promise;
    t.is(reads, 2, 'the peer refreshed the signed checkpoint only once');
    t.ok(verify.calledOnce, 'no repeat VDF verification');
    return { network, peer, round, response };
}

test('an epoch reaches quorum while unrelated transactions advance both final signed reads', async t => {
    const { network, peer, round, response } = await requestApprovalDuringUpdates(t, async (network, state) => {
        const { proposer } = network;
        const before = state.getSignedLength();
        const recipient = await new WalletProvider(proposer.config).generate({ derivationPath: proposer.config.derivationPath });
        await network.appendAdmin((factory, validity) => factory.buildCompleteBalanceInitializationMessage(
            proposer.wallet.address, recipient.address, $TNK(1n), validity
        ));
        await network.waitForReplication('unrelated balance signed', () => state.getSigned(recipient.address));
        t.ok(state.getSignedLength() > before, 'a balance update advanced the signed view');
    });
    t.is(response.resultCode, ConsensusResultCode.OK);
    if (!response.approval) return t.fail('the proposer did not receive a verified signature');
    const signatures = await assertSignedEpoch(t, network);
    t.ok(signatures.includes(peer.wallet.address), 'the signed epoch includes the affected peer');
    await waitFor('round completion', () => round.completed);
});

test('a peer rejects the old proof when the signed difficulty changes during the final read', async t => {
    const { response } = await requestApprovalDuringUpdates(t, async (network, state, read) => {
        if (read !== 1) return;
        const { proposer } = network;
        const difficulty = (await state.requireSignedConsensusConfig()).configData.difficulty + 1;
        const payload = await buildSetConsensusConfigPayload({ adminBootstrap: proposer }, {
            txValidity: await proposer.state.getCurrentTxv(), messageConfig: proposer.config,
            difficulty, discriminantBitSize: VDF_DISCRIMINANT_BITS
        });
        await proposer.state.append(payload);
        await network.waitForReplication('updated VDF difficulty signed', async () =>
            (await state.requireSignedConsensusConfig()).configData.difficulty === difficulty
        );
    });
    t.is(response.resultCode, ConsensusResultCode.CONSENSUS_CONFIG_MISMATCH);
    t.absent(response.approval);
});

test('validation completing after an epoch is signed cannot delay the next epoch round', async t => {
    const network = await createConsensusNetwork(t);
    const peer = network.nodes[1];
    const validationEntered = network.deferred();
    const resumeValidation = network.deferred();
    const validationCompleted = network.deferred();
    // Hold delivery of an already validated result, after the final signed epoch check.
    const validate = V1EpochProofProposalRequest.prototype.validate;
    const validation = sinon.stub(V1EpochProofProposalRequest.prototype, 'validate').callsFake(async function (payload, connection) {
        const result = await validate.call(this, payload, connection);
        if (this._state === peer.state && payload.proof_proposal.epoch.readBigUInt64BE() === 1n) {
            validationEntered.resolve();
            await resumeValidation.promise;
        }
        return result;
    });
    t.teardown(() => validation.restore());
    function onValidated(event) {
        if (event.proofProposal.epoch.readBigUInt64BE() === 1n) validationCompleted.resolve(event);
    }
    peer.state.on(CustomEventType.EPOCH_PROPOSAL_VALIDATION_SUCCESS, onValidated);
    t.teardown(() => peer.state.off(CustomEventType.EPOCH_PROPOSAL_VALIDATION_SUCCESS, onValidated));

    const first = network.startRound();
    await validationEntered.promise;
    await assertSignedEpoch(t, network);
    await waitFor('first round completion', () => first.completed);
    await network.openOperations(peer);

    // Capture the real machine without changing its transitions or handlers.
    let machine;
    const enter = EpochStateMachine.prototype.enter;
    const entered = sinon.stub(EpochStateMachine.prototype, 'enter').callsFake(function (...args) {
        machine = this;
        return enter.apply(this, args);
    });
    t.teardown(() => entered.restore());
    const vdfEntered = network.deferred();
    const resumeVdf = network.deferred();
    const calculate = peer.operations.calculateVDF.bind(peer.operations);
    peer.operations.calculateVDF = async (...args) => {
        const result = await calculate(...args);
        vdfEntered.resolve();
        await resumeVdf.promise;
        return result;
    };
    const second = network.startRound(peer);
    await vdfEntered.promise;
    t.is(machine.context.currentEpoch, 1n, 'the next round loaded the newly signed parent');
    t.absent(machine.context.remoteProposalReceived);

    resumeValidation.resolve();
    const event = await validationCompleted.promise;
    t.is(event.proofProposal.epoch.readBigUInt64BE(), 1n, 'real protocol validation finishes for the previous epoch');
    t.absent(machine.context.remoteProposalReceived, 'the late success cannot impose a remote proposal wait');
    resumeVdf.resolve();

    await assertSignedEpoch(t, network, { epoch: 2n, proposer: peer });
    await waitFor('second round completion', () => second.completed);
    t.absent(machine.context.remoteProposalReceived);
});
