# MSB hardforks and the pre-genesis upgrade to 0.3.x

An Autobase fork marks the boundary between contract versions. The new
transaction validity (TXV) rules take effect only when `SET_GENESIS_EPOCH`
succeeds.

HF001 keeps the contracts from the pre-genesis commit running on the
network and adds one agreed fork operation. Choose that commit when
preparing the upgrade. The fork definition and signature domain depend on
the fork history, independently of the MSB package version. Subsequent
forks use the same `ForkExecutor` in `src/core/hardfork/`. A regular
release sets `transition: null`. Only a transitional release can execute
the plan bundled with it.

## Rehearse locally

Install dependencies and run these commands from the repository root.
The default test fixture is the commit for `v0.2.34`. Set `MSB_LEGACY_REF`
to a release tag or full commit SHA to test a different source. When a
checkout lacks that revision, the test helper fetches it from `origin`
into a temporary Git repository. The tests use the dependencies installed
in the current checkout.

```sh
node scripts/hardfork/rehearse.mjs
./node_modules/.bin/brittle-node -t 90000 tests/unit/state/hardfork.test.js tests/integration/hardfork.test.js tests/integration/hardforkTxv.test.js tests/unit/state/apply/state.apply.transactionValidity.test.js
```

The rehearsal uses disposable wallets and a temporary store. It starts on
the selected release and runs HF001. It adds, removes and re-adds a writer, checks that
the historical writer index is unchanged, then initializes genesis, runs
HF002 and reaches epoch 2. The tests also cover a three-indexer network,
a membership change, a new node joining, a direct upgrade from HF001 to
HF003 and recovery from an interrupted migration. Both commands run
without a DHT.

`npm run test:integration` includes the HF001 transfer test. Three indexers
and a separate validator restart on the same stores. Transfers signed
before HF001 remain valid through epoch 0, including the genesis batch. Epoch 1
expires the old TXV even for a transfer already in the validator's queue.

## Select the HF001 source

Identify the exact commit running on the indexers. Resolve the release tag
once and keep the resulting SHA for the tests and the build. For example,
if the network runs `v0.2.50`, use the following commands in a checkout
that contains that tag.

```sh
MSB_LEGACY_REF=$(git rev-parse --verify 'refs/tags/v0.2.50^{commit}') || exit 1
export MSB_LEGACY_REF
npm run test:integration
node scripts/hardfork/rehearse.mjs
```

Both runs report the package version and commit. Each builds a bridge
from the resolved SHA and checks its source metadata. Repeat both runs
if the deployed commit changes. A different MSB release may change the
legacy state layout, codecs or Autobase APIs. Review these changes and
rehearse with the deployed dependencies and a copy of the network state
before scheduling the fork.

## Prepare the HF001 transitional release

1. Back up the stores. Pause user writes and membership changes. Wait until
   the entire MSB view is signed. Leave genesis uninitialized.
2. Generate a plan from the same fork point on each pre-genesis node.
   The examples assume access to a local `msb` instance and its configuration.
   You can import the planning functions from this repository before
   building the transitional release.

   ```js
   import { createForkPlan } from './scripts/hardfork/legacy.js';

   const plan = await createForkPlan(msb.state.base, msb.config);
   console.log(JSON.stringify(plan, null, 2));
   ```

3. Compare every field across nodes and save the agreed plan as `plan.json`.
   The agreed indexed system length **F** is `system.length`. Only
   acknowledgements (ACKs) may occur between the signed system length and
   F. The plan also records the network ID, bootstrap key, keys and hashes
   of both trees, MSB view length **N**, indexer order, admin address,
   admin writer key and the position of the next entry in the admin log.
4. Build the transitional release in a directory that does not yet exist.
   The builder requires an explicit local tag or full commit SHA in
   `--from`. Use the SHA verified above. The builder checks the HF001 plan
   identity and the legacy Autobase apply registration before creating
   the output directory. It does not open a store or publish transactions.

   ```sh
   node scripts/hardfork/build-bridge.mjs \
       --from "$MSB_LEGACY_REF" \
       --plan plan.json \
       --output ../msb-transition
   cd ../msb-transition
   cat scripts/hardfork/source.json
   npm ci
   ```

5. Compare the commit in `scripts/hardfork/source.json` with the tested
   SHA. Source metadata is local to the build. All indexers must receive
   the same bridge and plan. Rebuild any earlier prototype bridge and
   sign a fresh operation with the shared fork domain.

## Execute HF001 and verify the checkpoint

Once all indexers confirm they are ready, the admin can sign and append
one entry using the transitional release. If an ACK changes the expected
writer position or the state advances before signing, agree on a new plan
and rebuild the transitional release.

```js
import plan from './scripts/hardfork/plan.js';
import { signForkPlan } from './scripts/hardfork/legacy.js';

const payload = await signForkPlan(msb.state.base, msb.config, plan, msb.wallet);
await msb.state.append(payload);
```

If the connection drops, check the entry position in the admin log before
retrying. Migration starts when Autobase accepts `host.fork()`. Keep writes
paused throughout verification. Wait for the keys to change and for a
quorum to sign the new system.

Choose a signed system length **S** that every indexer can verify. S must exceed
the new system's prologue length and include the admin entry. Generate
the checkpoint on each indexer using the same S and compare the results.

```js
import { createForkCheckpoint } from './scripts/hardfork/checkpoint.js';

const checkpoint = await createForkCheckpoint(msb.state.base, plan, S);
console.log(JSON.stringify(checkpoint, null, 2));
```

All indexers must agree on the new system and view keys, hashes, lengths,
original bootstrap key and indexer order. The view hash at N must match
the pre-fork hash. Autobase rewrites the final system entry at F, so the
new system has a different hash. If any check fails, keep writes paused
and preserve both copies of the state.

## Start 0.3.x and initialize genesis

Set `checkpoint` in [`HF001.js`](../../src/core/hardfork/forks/HF001.js)
to the agreed checkpoint and include it in the authenticated release.
A value of `null` prevents startup on the canonical mainnet bootstrap.
Do not accept a checkpoint supplied by an arbitrary peer.

A node with a pre-HF001 store must first run the transitional release.
A new node downloads signed data from the pinned system and verifies both
tree prefixes and the indexer set before running the contracts. Missing
data or an invalid checkpoint stops startup. Keep the pinned system and
view data available for new nodes.

The 0.3.x contracts stop updating `wrl` and `wri/<index>` as soon as they
take over at HF001, before genesis. No cleanup or backfill is required.
`getWriterLength()` and `getWriterIndex(index)` still read the old entries
and return `null` on a fresh 0.3.x network. The contracts keep the
`wka/<writingKey>` address mapping and the `wk` field on node entries.
`/stats` uses `getActiveWriterCount()` to count active writers, including
the admin and excluding other indexers.

This procedure uses internal APIs from Autobase 7.20.1. Repeat the local
rehearsal whenever you change the Autobase version.

Verify balances, roles, the view at N and the existing TXV. Submit
`SET_GENESIS_EPOCH` with the TXV calculated from the indexer set active
at the time of the operation. Once genesis is signed, compare the result
of `GET /v1/txv` with the epoch 0 proof hash.

## Prepare subsequent forks

Each entry in [`forks/index.js`](../../src/core/hardfork/forks/index.js)
uses a preset such as `...getNetworkIdentity(ENV.MAINNET)` to read the
bootstrap and network ID from [`env.js`](../../src/config/env.js).
To support another network, add a separate entry with its preset, ordered
list of confirmed forks and optional transition plan. A node's bootstrap
override leaves these definitions unchanged.

The last fork in the list sets the minimum state required by the release's
contracts. Package versions are descriptive. Changing the version number
alone does not activate a fork.

1. Add a module under `src/core/hardfork/forks/`. For example, use
   `HF002.js` for the successor to HF001.

   ```js
   export default {
       id: 2,
       previousFork: 1,
       name: 'example',
       checkpoint: null
   };
   ```

2. Keep the pre-HF002 contracts in place. Back up the stores and pause
   state changes, including epoch publication and indexer membership
   changes. Agree on a plan across all indexers as for HF001. Since
   Autobase rewrites the entry at F, F must exceed the system length
   in the previous checkpoint. ACKs alone can advance the system far
   enough. Only HF001 requires genesis to be uninitialized.

   ```js
   import HF002 from './src/core/hardfork/forks/HF002.js';
   import { ForkExecutor } from './src/core/hardfork/ForkExecutor.js';

   const executor = new ForkExecutor(HF002);
   const plan = await executor.createPlan(msb.state.base, msb.config);
   ```

3. Keep `forks: [HF001]` in the transitional release. Import HF002 and the
   agreed plan in `forks/index.js`, then set `transition: { fork: HF002, plan }`.
   Distribute the release to all indexers. The `build-bridge.mjs` script
   is specific to the pre-genesis HF001 upgrade.
4. Once all indexers are ready, sign the plan on the admin node. Use the
   exact `plan` object bundled with the transitional release.

   ```js
   const payload = await executor.signPlan(msb.state.base, msb.config, plan, msb.wallet);
   await msb.state.append(payload);
   ```

5. Wait for the new system to collect quorum signatures. Follow the HF001
   checkpoint procedure to compare results across indexers at the same
   signed length S.

   ```js
   import { createForkCheckpoint } from './src/core/hardfork/CheckpointVerifier.js';

   const checkpoint = await createForkCheckpoint(msb.state.base, plan, S);
   ```

6. In the release with the new contracts, populate `HF002.checkpoint` and
   set `forks: [HF001, HF002]` and `transition: null`. Keep all previous
   checkpoints unchanged. Verify startup, the state and the current epoch
   before resuming writes. Initialize genesis only once.

### Startup and local migrations

At startup, `HardforkManager` selects a checkpoint based on the signed
system length and verifies its history. If verification fails, startup
stops. A node at a recognized older checkpoint can advance directly to
the latest checkpoint without replaying intermediate contract versions.
Its entire local MSB view must be signed and match the corresponding
prefix of the downloaded view. A node with an up-to-date store can start
locally. The boundary check during `apply` takes constant time regardless
of the number of forks.

A fork can define two optional hooks.

- `checkView(view)` checks additional conditions when the node creates
  and executes a fork plan.
- `migrate({ checkpoint, get, set })` updates node-local metadata.
  `get(name)` and `set(name, bytes)` access the local writer's `userData`.

After checkpoint verification, the node runs migrations in fork order,
including on a fresh store. It records each step only after it succeeds.
Make each step idempotent so the node can safely retry an interrupted
migration. Changes to shared MSB state require a consensus operation.

## TXV rules

Before genesis, `M` is the BLAKE3 hash of the indexer keys concatenated
in `system.indexers` order. Writer log lengths are excluded.
`H(n)` is the 32-byte `epochProofHash` stored at `/epoch/<n>`.

| State | Current TXV | Previous TXV |
| --- | --- | --- |
| Before genesis, including after the fork | M | None |
| Epoch 0 | H(0) | TXV accepted by `SET_GENESIS_EPOCH` |
| Epoch n ≥ 1 | H(n) | H(n − 1) |

MSB reads the epoch number at `/epoch/current` and both hashes from the
same view or batch. After genesis, indexer changes and ACKs leave both
values unchanged. The window advances only when MSB accepts the next
epoch. A delayed epoch extends transaction validity.

In epoch 0, the previous TXV comes from the `cco.txv` field of the
confirmed `SET_GENESIS_EPOCH` operation. Hyperbee stores its receipt
immediately after `/consensus/config/record/0`. Preserve this write order
when changing the contract. It lets a node recover the exact TXV used at
genesis after a restart, even if the indexer set changed between the
checkpoint and genesis. MSB stores no separate TXV entry.

After genesis, `GET /v1/txv` returns the latest signed epoch proof hash
as a hex string. Autobase can still replace an unsigned local proposal.
The broadcast handler and transaction pool check both valid TXVs against
the current local view. A TXV outside the window yields `TX_EXPIRED`.
RPC returns HTTP 400 with `Transaction has expired.` The client must
fetch a new TXV and sign the transaction again. Contracts return `FAILURE`
and apply the existing penalty rules.
