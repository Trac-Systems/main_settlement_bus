# MSB hardforks and the pre-genesis upgrade to 0.3.x

HF001 changes the contracts. Epoch-based transaction validity (TXV) starts
later, when `SET_GENESIS_EPOCH` succeeds. The transitional release (bridge)
runs the selected legacy contracts and recognizes one agreed fork operation.
Only the admin appends it.

## HF001 maintenance window (3 → 1 → 3 indexers)

The procedure below temporarily makes the admin the sole indexer. Let
**A** be the admin and **B**, **C** the other indexers in the original
Autobase order. Use this sequence when the initial order is **A, B, C**.
During the single-indexer phase, progress depends entirely on A.

| Phase | Operator action | Indexers after confirmation | Resulting Autobase quorum |
| --- | --- | --- | --- |
| Pause | Stop public writes and record the original keys and TXV | A, B, C | 2 of 3 |
| Legacy | A runs `/remove_indexer <C-address>` and waits for confirmation | A, B | 2 of 2 |
| Legacy | A runs `/remove_indexer <B-address>` and waits for confirmation | A | 1 of 1 |
| Isolated bridge | A creates the plan, executes HF001 once and saves the checkpoint | A | 1 of 1 |
| Catch-up | B and C reopen their stores on the bridge as writers and verify A's checkpoint | A | 1 of 1 |
| 0.3.x | A runs `/add_indexer <B-address>` and waits for confirmation | A, B | 2 of 2 |
| 0.3.x | A runs `/add_indexer <C-address>` and checks the restored order and TXV | A, B, C | 2 of 3 |
| Genesis | A runs `/init_genesis` once. Keep public writes paused through epoch 0 | A, B, C | 2 of 3 |
| Resume | Confirm epoch 1, check a fresh transfer and reopen traffic | A, B, C | 2 of 3 |

Slash commands run in the interactive MSB console. Replace address
placeholders with wallet addresses. The JavaScript examples use an open
local `msb` instance and its configuration. The shell commands run in
the upgrade checkout. Pausing traffic, isolating hosts, backups and release
distribution are operator actions. This repository has no `msb-hf` CLI.

## Rehearse locally

Install dependencies and run the [HF001 integration tests](../../tests/integration/hardforkTxv.test.js)
from the repository root.

```sh
./node_modules/.bin/brittle-node -t 90000 tests/integration/hardforkTxv.test.js
```

The **3 → 1 → 3** test uses disposable wallets and stores for three indexers
and one validator. It closes the other nodes, runs the actual bridge on A
without replication, then reconnects the original stores on that bridge.
It checks the common checkpoint, restores B and C on 0.3.x and restarts.
At epoch 1 the validator rejects a held transfer signed before maintenance
and all four nodes confirm a fresh transfer. A reader that missed both
rotations catches up by fast-forward, retrieves missing HF001 blocks on
restart and then restarts offline. A separate test keeps all three
indexers active across HF001 and exercises transfers in the genesis batch
and the validator queue. Both run under `npm run test:integration`.

Additional checks cover writer history, subsequent forks, late joins and
recovery from an interrupted migration. The standalone rehearsal starts
with one indexer and continues through HF002 and epoch 2.

```sh
node scripts/hardfork/rehearse.mjs
./node_modules/.bin/brittle-node -t 90000 tests/unit/state/hardfork.test.js tests/integration/hardfork.test.js tests/unit/state/apply/state.apply.transactionValidity.test.js
```

These checks run without a DHT and use dependencies from the current
checkout. The default legacy fixture is the commit for `v0.2.34`. If the
chosen revision is missing locally, the test helper fetches it from
`origin` into a temporary Git repository.

## Select the HF001 source

Identify the exact legacy commit deployed on the indexers. Resolve its tag
once and keep the SHA for the tests and the build. Replace `v0.2.34` below
with the deployed tag. The bridge builder needs that revision locally.

```sh
MSB_LEGACY_REF=$(git rev-parse --verify 'refs/tags/v0.2.34^{commit}') || exit 1
export MSB_LEGACY_REF
npm run test:integration
node scripts/hardfork/rehearse.mjs
```

Both runs print the version and commit and verify the bridge source.
Repeat them if the deployed revision changes. Rehearse on isolated copies
of the stores with the deployed dependencies before scheduling maintenance.
This process uses Autobase 7.20.1 internal APIs. Repeat the rehearsal if
you change Autobase.

## 1. Pause traffic and record the original membership

1. Agree on a maintenance window with exchanges. Pause deposits, withdrawals,
   public transaction submission and automated writers. Let outstanding
   transactions settle. Keep replication and acknowledgements (ACKs) running.
2. Back up each store and its wallet securely using a consistent snapshot or
   a clean shutdown. Preserve each machine's own store, wallet, network ID
   and bootstrap across releases. Never run two processes on the same store.
3. Run these checks on A, B and C before the first removal. Record the
   admin identity, the ordered writing keys, their wallet addresses and
   the original TXV. Check that genesis is unset and A can pay the fees
   for both removals and both promotions.

```text
/core
/indexers_list
/node_status <B-address>
/node_status <C-address>
/get_txv
/confirmed_length
/unconfirmed_length
```

**After every membership operation**, wait for the expected ordered keys
and roles on all three nodes. Check that `/confirmed_length` equals
`/unconfirmed_length` and that `msb.state.base.system.pendingIndexers` is
empty. Compare the signed view length and hash across nodes. The TXV changes
with membership, so build each operation only after the previous one settles.

```js
const view = msb.state.base.view.core;
const length = view.signedLength;
console.log(length, (await view.treeHash(length)).toString('hex'));
```

## 2. Reduce the legacy set to A

On **A**, run `/remove_indexer <C-address>`. Confirm **A, B**. Keep both
online because the next change requires both signatures. Then run
`/remove_indexer <B-address>` and confirm **A**. B and C must remain
registered writers with their original writing keys. Switching off two
machines while the set is still A, B, C leaves A without quorum.

Stop B, C and other managed writers. Isolate A from inbound and outbound
peer traffic, including existing connections. A different Hyperswarm
topic alone still allows direct peer connections. Keep this isolation
across the bridge restart. Save a consistent copy of the settled admin
store and record the single-indexer TXV. Leave genesis unset.

## 3. Prepare the HF001 transitional release

Generate the plan on **A** from the isolated, fully signed legacy view.
Import the planning helper from the upgrade checkout. Save the JSON
output as `plan.json`.

```js
import { createForkPlan } from './scripts/hardfork/legacy.js';

const plan = await createForkPlan(msb.state.base, msb.config);
if (plan.indexers.length !== 1 || plan.indexers[0] !== plan.admin.key) {
    throw new Error('Expected the admin as the sole indexer.');
}
console.log(JSON.stringify(plan, null, 2));
```

Check the network ID, bootstrap, admin address and writer key against
your records. The plan binds the next admin log position, the keys and
hashes of both trees, the indexed system length **F** and the MSB view
length **N** after the removals. Only ACKs may occur between the signed
system length and F.

Build the bridge once in a new directory. The builder checks the plan
identity and legacy apply registration without opening a store or
publishing a transaction.

```sh
node scripts/hardfork/build-bridge.mjs \
    --from "$MSB_LEGACY_REF" \
    --plan plan.json \
    --output ../msb-transition
cd ../msb-transition
cat scripts/hardfork/source.json
npm ci
```

Check the commit in `scripts/hardfork/source.json` against the tested SHA.
Keep this exact build and bundled plan for all returning nodes.

## 4. Execute HF001 on A and save the checkpoint

Restart only **A** on the bridge with its existing store. Keep A isolated.
The signing helper rebuilds the plan and verifies the next admin writer
position. If the state or an ACK changed the plan **before signing**,
regenerate the plan and rebuild the bridge.

```js
import plan from './scripts/hardfork/plan.js';
import { signForkPlan } from './scripts/hardfork/legacy.js';

const payload = await signForkPlan(msb.state.base, msb.config, plan, msb.wallet);
await msb.state.append(payload);
```

**Append once.** Migration starts when Autobase accepts `host.fork()`.
If the outcome is uncertain, inspect the planned admin log position and
the system and view keys before taking any further action. Never retry
blindly or roll back a single store after the fork.

Wait for both keys to rotate and for a signed system length **S** above
the new system's prologue at F that includes the admin entry. An idle
bridge may need empty ACKs (`await msb.state.append(null)`) after rotation.
Save the verified output as `checkpoint.json` and keep S for the other nodes.

```js
import { createForkCheckpoint } from './scripts/hardfork/checkpoint.js';

const S = msb.state.base.signedLength;
const checkpoint = await createForkCheckpoint(msb.state.base, plan, S);
console.log(JSON.stringify(checkpoint, null, 2));
```

The checkpoint must list A alone and preserve the view length N and
its hash. Autobase rewrites the final system entry at F, so the system
hash changes.

## 5. Bring the writers back through the bridge

Keep public traffic paused. Allow replication among the maintenance nodes.
Reopen B, C and any returning validators on the same bridge with their
original stores and wallets. They catch up as writers. Do not sign or
append another fork operation.
For each returning store, import the bundled plan and call
`createForkCheckpoint(msb.state.base, plan, S)` with **A's saved S**.
Compare every field with `checkpoint.json`, including both keys, lengths,
hashes, bootstrap, admin position and indexer order.

If any check fails, keep writes paused and preserve the stores and
artifacts for investigation. Once the results match, set `checkpoint`
in [HF001.js](../../src/core/hardfork/forks/HF001.js) to the verified
single-indexer checkpoint and distribute the authenticated 0.3.x release.
Keep that checkpoint unchanged after restoring B and C.

Keep a peer with the signed HF001 data available for returning nodes.
Use the keys in the authenticated release to determine how to recover a
store that has fewer than S signed system entries.

- If the store still uses the pre-HF001 keys, finish the bridge procedure.
- If both the system and MSB view keys already match HF001, start 0.3.x
  with access to that peer. The node can fetch the remaining ACKs and
  verify the checkpoint and the existing signed view before resuming.
- A fresh store can download and verify the checkpoint directly.

A missing checkpoint blocks startup on the canonical mainnet bootstrap.
Never accept a checkpoint supplied by an arbitrary peer.

## 6. Restore B and C on 0.3.x before genesis

Start all participating nodes on the same 0.3.x release. Verify the signed
view at N, balances, roles and the single-indexer TXV before any writes.

1. On A run `/add_indexer <B-address>`. Confirm **A, B** with both online.
2. On A run `/add_indexer <C-address>`. Confirm **A, B, C** and compare
   all three writing keys in order with the original record.
3. Verify that `/get_txv` matches the value recorded before maintenance.
   Stop here if the keys, order or TXV differ. Adding C before B changes
   the hash. Initializing genesis with A alone would retain A's TXV as
   the previous value throughout epoch 0.

## 7. Initialize genesis and reopen traffic

On **A**, run `/init_genesis` once with the approved VDF parameters.
Confirm the signed epoch and TXV on all three nodes. An upgraded RPC
node can also report `GET /v1/current-epoch?confirmed=true` and `GET /v1/txv`.

| Signed epoch | Current TXV | Previous TXV | Public traffic |
| --- | --- | --- | --- |
| 0 | Epoch 0 proof hash | Original three-indexer TXV | Paused |
| 1 | Epoch 1 proof hash | Epoch 0 proof hash | Eligible to resume |

Keep public writes paused until all three nodes confirm epoch 1 and
agree on the signed state. The original TXV has now expired. Check a
fresh transfer through an upgraded validator, reconcile deposits and
withdrawals, then reopen submission and notify exchanges. Extend the
window if any check is outstanding. Elapsed time alone does not resume
traffic.

### Writer history

The 0.3.x contracts stop updating `wrl` and `wri/<index>` as soon as they
take over at HF001, before genesis. No cleanup or backfill is required.
`getWriterLength()` and `getWriterIndex(index)` still read the old entries
and return `null` on a fresh 0.3.x network. The contracts keep the
`wka/<writingKey>` address mapping and the `wk` field on node entries.
`/stats` uses `getActiveWriterCount()` to count active writers, including
the admin and excluding other indexers.

### Keeping all indexers active

HF001 also supports keeping all active indexers through the fork. Skip
the removals, isolation and promotions. Replace the single-indexer check
in step 3 with a check for the original ordered keys. Compare every plan
field across indexers and deploy the same bridge to all before A signs.
Compare checkpoints at the same signed length S.

## Prepare subsequent forks

Each entry in [`forks/index.js`](../../src/core/hardfork/forks/index.js)
uses a preset such as `...getNetworkIdentity(ENV.MAINNET)` to read the
bootstrap and network ID from [`env.js`](../../src/config/env.js).
To support another network, add a separate entry with its preset, ordered
list of confirmed forks and optional transition plan. A node's bootstrap
override leaves these definitions unchanged.

The last fork in the list sets the minimum state required by the release's
contracts. The fork history determines the signature domain independently
of package versions. A regular release sets `transition: null`. Only a
transitional release can execute its bundled plan.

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
   changes. Keep the current indexers connected and agree on a plan. Since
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

At startup, `HardforkManager` checks the latest checkpoint covered by the
signed system length. A complete, current store can start offline. After
a fast-forward, some historical blocks may be missing even when the
signed length is sufficient. Autobase stays paused while the node starts
temporary replication and repeats verification. If the download times
out, restore access to a peer with the required data and restart the same
store. A checkpoint mismatch stops startup.

A node at a recognized older checkpoint can advance directly to the
latest checkpoint without replaying intermediate contract versions.
Its entire local MSB view must be signed and match the corresponding
prefix of the downloaded view. The boundary check during `apply` takes
constant time regardless of the number of forks.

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
