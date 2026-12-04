# Solana Staker

## TruStake on Solana
The TruFin SOL staking vault provides users with a reliable way to stake SOL on the Solana network. Users can deposit SOL and receive a receipt in the form of the reward-bearing TruSOL token, which can be used to redeem staked SOL back into their wallet.
Users can either choose the validator they wish to delegate their SOL to or let the vault efficiently manage validator selection.

The TruFin SOL staking vault is built on top of the standard Solana Stake Pool Program
[SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy](https://explorer.solana.com/address/SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy) with the additional feature of users whitelisting.


## Whitelist
Users of our vault must be whitelisted to ensure they have completed offline AML/KYC checks and other onboarding requirements. The contract verifies whether a user is whitelisted during deposit operations. 
The whitelist mechanism allows TruFin to revoke a user's whitelist status if they exhibit malicious behavior, thereby safeguarding the integrity of the protocol.

### Third-party agents (custodians)
A regular agent can register third-party agents, such as custodians that KYC their own clients, with `AddThirdPartyAgent` (`programs/staker/src/instructions/third_party_whitelist.rs`, design in `docs/third-party-whitelisting.md`). A custodian whitelists a client with `ThirdPartyAddUserToWhitelist`, which also records the client as claimed by that custodian and can run in the same transaction as the client's first `deposit`. The user does not sign; the custodian's signature is the attestation that it has KYC'd them. Only users with no status and no existing claim can be claimed, so a custodian cannot re-whitelist a blacklisted user or take over a user whitelisted by TruFin or claimed by another custodian. A custodian can only blacklist or clear the users it has claimed (`ThirdPartyAddUserToBlacklist`, `ThirdPartyClearUserStatus`), and cannot add or remove agents. Clearing also releases its claim, and a custodian can never lift a blacklist. The status a custodian sets is the same whitelist status the TruFin vault programs read, so whitelisting by a custodian grants access to those vaults as well as to the Staker.

Custodians are a trusted role, like regular agents, and TruFin keeps full control: a regular agent can change any user's status, release any claim with `AgentReleaseThirdPartyUser`, and remove a custodian with `RemoveThirdPartyAgent`. Blacklisting is the only lasting revocation. A user that a regular agent clears has no status again but stays claimed. No other custodian can whitelist them until the claim is released. The custodian holding the claim cannot call `ThirdPartyAddUserToWhitelist` directly, but it can release its own claim with `ThirdPartyClearUserStatus`, which accepts a user with no status, and then whitelist them again. To keep a custodian's user out, blacklist them.

Releasing a claim or removing a custodian does not change any user's status: the custodian's users stay whitelisted until a regular agent clears or blacklists them. Claims are not removed by the regular-agent whitelist instructions or by removing the custodian. A regular agent can release them at any time, before or after the removal. Until a claim is released, no other custodian can claim that user, and a custodian registered again under the same key regains its claims.

## Pausability
The contract includes a pausability feature, enabling the owner to temporarily halt deposits to the pool.
This is useful in emergencies, allowing the protocol to suspend operations while remediation is carried out.

## Deposits and Withdrawals
- Deposits: Users deposit SOL to the stake pool through the Staker program, which enforces whitelist checks. Deposit-stake operations are not permitted.
- Withdrawals: TruSOL tokens can be redeemed for staked SOL directly from the stake pool by invoking the `WithdrawStake` instruction of the Stake Pool Program. SOL withdrawals are not permitted. Whitelist checks are not enforced on withdrawals.

The deposit instructions do not pin the stake pool or its token accounts: `stake_pool`, `pool_reserve`, `withdraw_authority`, `validator_list`, `pool_mint`, `fee_token_account`, `referral_fee_token_account` and `user_pool_token_account` are all supplied by the caller. The Stake Pool Program checks them against the `stake_pool` account it is given, which only has to be a pool of the Stake Pool Program whose SOL deposit authority is the Staker's deposit PDA or unset (and, for `deposit_to_specific_validator`, whose staker is the Staker's staker PDA); the Staker does not check that it is TruStake's pool, and the pool tokens go to whichever token account of the pool mint the caller names. The client building the transaction (the web app, or an integrating program such as the Raydium vault) is the trust boundary: it must pass the TruStake pool's accounts and the user's own TruSOL account. A caller who passes other accounts only affects their own deposit.

### Deposit pricing
Both deposit instructions (`deposit` and `deposit_to_specific_validator`) CPI the Stake Pool Program's permissionless `UpdateStakePoolBalance` right before `DepositSol`, so every deposit is priced from a fresh pool total; this is why `deposit` takes the pool's `validator_list` account. `DepositSol` prices the mint from the cached `total_lamports`, and its only freshness check is that the pool was updated in the current epoch. SOL that reaches the reserve outside `DepositSol` (a plain transfer, such as the one `add_validator` makes to fund the new validator stake) is not in that total until the next `UpdateStakePoolBalance`, and a deposit in between would mint at the stale price and capture part of that SOL from the incumbent holders. The update adds the reserve's live balance to the validator list's cached figures, though, so lamports sent straight to a validator or transient stake account mid-epoch are only counted at the next `UpdateValidatorListBalance` that covers that validator, in practice the next epoch's, and a deposit before then still mints without them. Operational credits to the pool should therefore go to the reserve, or be sent together with a validator list and pool update. Mid-epoch the update only folds such a delta into `total_lamports` and mints the epoch fee on it to the manager fee account; when the validator list is already updated for a new epoch but the pool is not, the deposit's update also completes the pool's epoch update. It fails unless every validator list entry is updated for the current epoch, which `DepositSol` requires anyway. Before the validator list is updated for a new epoch, a deposit therefore fails in the `UpdateStakePoolBalance` CPI with `StakeListOutOfDate` (0x10), not in `DepositSol` with `StakeListAndPoolOutOfDate` (0x11).


### Withdrawal source
`WithdrawStake` splits stake out of the one account the caller names, and the Stake Pool Program (v2.2.0, on mainnet since 15 November 2026) decides from the validator list which account that may be. A validator with `Active` status whose active (or transient) stake exceeds `rent + 2 × minimum delegation + lamports per pool token` still has *withdrawable* stake, a margin that lets a split leave both halves at the minimum delegation (1 SOL under the Core BPF stake program); before v2.2.0 the margin was a single minimum delegation. In order:

- while any validator has withdrawable active stake, the withdrawal must split a validator's active stake account and leave at least `rent + minimum delegation` behind;
- otherwise, while any validator has withdrawable transient stake, or the named validator has transient stake at all, it must split that validator's transient stake account under the same rule;
- otherwise it may come out of the reserve, or take a validator's active stake account whole, after which the validator entry is `ReadyForRemoval`.

`scripts/withdraw-stake.ts` mirrors this selection, as the web-api does for the maximum withdrawal it reports, and `tests/withdrawals.test.ts` pins it, so both must move with the Stake Pool Program.

## Fees
The pool inherits the standard Solana Stake Pool Program's fee fields. TruStake uses only the epoch (reward) fee and the withdrawal fee. The **deposit fee and referral fee are intentionally fixed at zero and are never enabled** — they exist only because they are part of the underlying Stake Pool Program, not because TruStake operates a deposit-fee or referral program.

- Epoch (reward) fee: a percentage of staking rewards, paid to the manager fee account each epoch. Active.
- Withdrawal fee: a small percentage charged on `WithdrawStake`. Active.
- Deposit fee: `0`. Not used and will not be enabled.
- Referral fee: `0`. Not used and will not be enabled.

Because the deposit and referral fees are fixed at zero, no pool tokens are ever minted to a deposit-fee or referral-fee account during a deposit. Consequently the `referral_fee_token_account` passed into the deposit instructions is inert: it is a caller-supplied account (as the Stake Pool Program's `DepositSol` CPI requires), but with a zero referral fee nothing is ever routed to it, so whichever account it points to cannot affect any funds. These values are set at pool initialization (`scripts/init-pool.ts`) and are not changed.

### Why the epoch and withdrawal fees are load-bearing
The epoch and withdrawal fees are not only revenue: they are what make donation-based share-price manipulation unprofitable, so **neither will be set to zero**. (The pool manager can change both with `SetFee`; see Manager.) The reserve stake account can be credited by anyone with a plain `SystemProgram.transfer`, and the permissionless `UpdateStakePoolBalance` folds any such unaccounted lamports into `total_lamports` as reward lamports. The epoch fee is charged on that delta, diluting a donor's own equity, and the withdrawal fee uses ceiling arithmetic, so a dust position cannot be redeemed at all — a one-token holding is consumed entirely by the fee. Together these make the classic donate-then-withdraw sequence non-profitable on a funded pool, one with live stake and a real token supply. They do not protect a pool with no or almost no supply, where the first depositor can inflate the share price; that is what the seed deposit below rules out (see Deposit sizing and pool bootstrap).

## Deposit sizing and pool bootstrap
The Staker deliberately imposes no minimum deposit, mints no dead shares at initialization, and applies no virtual share offset. `process_deposit` enforces the whitelist and pause state, refreshes the pool balance (see Deposit pricing) and forwards the caller's amount to the Stake Pool Program's `DepositSol`; deposit sizing is left to the depositor.

The Stake Pool Program mints 1:1 when a pool holds no assets or has no token supply, and otherwise mints `floor(lamports * supply / total_lamports)`. The 1:1 branch, and the rounding behaviour that makes a very small supply exploitable, are therefore reachable only at a freshly initialised pool or after every holder has exited — which is why TruStake seeds its pool and maintains stake in it. A pool holding live stake and a real token supply prices deposits proportionally, and the floor rounding costs a depositor at most one token.

Neither deposit instruction takes a minimum amount of pool tokens to receive: both CPI the Stake Pool Program's plain `DepositSol`, not `DepositSolWithSlippage`, so the mint is priced when the transaction executes, whatever price the depositor saw when signing. A client can estimate the mint by simulating the transaction before sending, but cannot enforce a minimum: that takes `DepositSolWithSlippage`, which would be a program change.

Seeding a new pool (a redeploy, or a new test pool) is a manual deployment step, not part of `scripts/init-pool.ts`, which funds the reserve with only its rent-exempt minimum, so the pool starts with no assets and no token supply. Before any user is whitelisted:

1. an agent whitelists a TruFin-controlled account (`just whitelist-user <address>`);
2. that account makes a seed deposit of at least 1 SOL through the Staker (`just deposit <name> <amount>`);
3. the seed's TruSOL is held for the life of the pool and never redeemed, so the supply never returns to zero.

These properties are why no economic floor is enforced in the program: the conditions under which one would matter do not occur on a funded pool, deposits are restricted to whitelisted users who complete AML/KYC checks and whose access can be revoked, and the fee configuration above removes the profit from attempting to manufacture them.


## Backend Processes
We run two backend processes to ensure smooth operations:

### Pool Maintenance Bot
This bot (`update_pool_solana` in TruFin-io/maintenance) keeps the pool updated by calling the `UpdateValidatorListBalance`, `UpdateStakePoolBalance` and `CleanupRemovedValidatorEntries` instructions of the pool. Its schedule, and when each run sends each instruction, are described in the maintenance repo's `docs/jobs.md`. A reserve credit is not in the pool's total until the next `UpdateStakePoolBalance`, whoever sends it (see Deposit pricing).
Maintenance tasks include managing stake accounts, distributing staking rewards, paying out fees, and updating the TruSOL token price.

A validator whose transient stake cannot be merged makes the merge-mode `UpdateValidatorListBalance` fail, which leaves the pool out of date and so blocks deposits and `WithdrawStake` for every user. This happens when the validator stake has been deactivated, usually by the permissionless `DeactivateDelinquent` on a delinquent validator, while a transient is in flight. The bot then updates that chunk of the validator list one validator at a time, updates the validator that cannot merge with `no_merge` so the rest of the pool update goes through, and fails the run naming the validator, which must then be removed from the pool. `deposit_to_specific_validator` and the stake manager's `increase_validator_stake` reject a validator stake that is deactivating or inactive, so neither can create such a transient on a validator already deactivated. One made earlier in the epoch, before `DeactivateDelinquent` runs, still can, and the bot's `no_merge` fallback covers that case.

### Stake Management Bot
This bot optimises the allocation of active stake across validators by allocating liquid SOL in the pool reserve or reducing stake on underperforming validators based on performance metrics and other considerations.

Because depositing to a specific validator is permissionless, a whitelisted user can add transient stake to a validator and briefly delay this bot's stake *decrease* / rebalancing on that validator for an epoch. This is an accepted, self-healing trade-off rather than a vulnerability: the delayed operation is yield optimisation (not safety-critical), no user funds are at risk, the actor bears a real recurring cost (SOL plus stake-account rent) on every cycle and can be removed in a single transaction via whitelist revocation, and the condition clears automatically as epoch maintenance proceeds.

Transient stake can still get in other users' way in two cases, neither of which puts funds at risk. Anyone can run `UpdateValidatorListBalance` with `no_merge` on a validator whose transient was activated, or (after a decrease) deactivated, in an earlier epoch: the validator then counts as updated for the epoch with its transient unmerged, and the Stake Pool Program refuses to add to a transient that is not activating this epoch, so validator-specific deposits (and stake increases) on that validator fail until the transient is merged: by a merge-mode `UpdateValidatorListBalance` for that validator, which anyone can send again within the epoch, or at the latest by the next epoch's update. And a transient on a validator whose stake has been deactivated can never merge, which stalls pool updates for everyone until the validator is updated with `no_merge` (see Pool Maintenance Bot); `deposit_to_specific_validator` and `increase_validator_stake` reject such a validator.

#### Ephemeral and transient stake seeds
The validator-specific instructions (`deposit_to_specific_validator`, `increase_validator_stake`, `decrease_validator_stake`) invoke the Stake Pool Program's *additional* stake operations. These move stake through two program-derived stake accounts whose addresses include a caller-chosen `u64` seed. The Staker takes both seeds from the caller, together with the matching accounts, so that neither address is ever fixed:

- **Ephemeral stake account** (`ephemeral_seed`): a short-lived, pool-global PDA. The Stake Pool Program creates it with `Allocate`/`Assign`, which tolerates an address that already holds lamports, so a single pre-funded fixed address could permanently block every validator-specific instruction. Callers pass a fresh (e.g. random) seed on every call, and a poisoned address is simply abandoned.
- **Transient stake account** (`transient_seed`): a per-validator PDA that holds stake while it activates or deactivates, until epoch maintenance (`UpdateValidatorListBalance`) merges it away. The validator list records the seed of the transient in flight (`transient_seed_suffix`) and whether one exists (`transient_stake_lamports`). The rule for the seed is:
  - while transient stake is in flight, pass the recorded `transient_seed_suffix` (the Stake Pool Program rejects any other seed with `InvalidSeeds`);
  - but if that transient was activated, or (after a decrease) deactivated, in an earlier epoch and is still unmerged (an outsider's `no_merge` update, see Stake Management Bot), a deposit or increase cannot add to it: send a merge-mode `UpdateValidatorListBalance` for the validator first, in the same transaction, and then pass a fresh seed, as the merge empties the recorded seed's address (`depositToValidatorSeed` in `tests/helpers.ts`, used by the `deposit-to-specific-validator` and `increase-stake` scripts);
  - otherwise pass a fresh seed, chosen at random like the ephemeral seed. A predictable choice such as the recorded suffix + 1 would be attacker-steerable: a whitelisted depositor can set the recorded suffix to any value while nothing is in flight, and so line up a refilled address as the next seed.

  A merged seed must never be reused. The merge leaves a zero-lamport, stake-owned account that anyone can keep alive by transferring its rent-exempt minimum in the same transaction, and the Stake Pool Program's next `Allocate` of that address then fails ("already in use"). With the seed hardcoded to `0` this was a permanent, permissionless denial of service against the three instructions; with a caller-supplied seed the refilled address is left behind, at the cost of one rent-exempt balance to the attacker. A transaction built against a stale validator list (a transient was created or merged in between) fails with `InvalidSeeds` and should be rebuilt from the current list. The maintenance and removal paths (`UpdateValidatorListBalance`, `RemoveValidatorFromPool`) derive the transient account from the validator list, so clients must do the same instead of assuming seed `0`; see `transientStakeSeedFor`, `depositToValidatorSeed` and `recordedTransientStakeSeed` in `tests/helpers.ts`, and the `decrease-stake` script (`transientStakeSeedFor`), the `deposit-to-specific-validator` and `increase-stake` scripts (`depositToValidatorSeed`) and the `remove-validator` script (`recordedTransientStakeSeed`).


## Authorities

### Initialization
The `owner` and `stake_manager` authorities are set once, at deployment, by the `InitializeStaker` instruction. Initialization is a trusted, one-time deployment step: the live program is already deployed and initialized, so there is no remaining front-run window against it, and the initialization-ordering risk was reviewed and accepted in audit. A hypothetical re-initialization takes no user funds, and the program can be redeployed.

### Owner 
The `owner` authority of the Staker program is set during contract initialization to a multi-signature account. 
The owner can:
- Pause and unpause the contract.
- Add or remove validators from the stake pool.
- Update the stake manager authority.

The owner is always also an agent, so it can manage agents and the whitelist. `InitializeStaker` creates the owner's agent account, and `ClaimOwnership` creates one for the new owner if they are not already an agent, with the new owner paying its rent. The owner's agent account cannot be removed and no agent can remove themselves, so there is always at least one agent. A former owner remains an agent until another agent removes them.

### Agents
Agents are not limited to the owner: **any agent** can
- add agents (`add_agent`, paying the new agent account's rent) and remove any agent other than the owner and itself (`remove_agent`); the removed agent account's rent is refunded to the agent that removes it;
- whitelist, blacklist or clear the status of any user (`add_user_to_whitelist`, `add_user_to_blacklist`, `clear_user_status`), including users onboarded by a third-party agent;
- add and remove third-party agents (`add_third_party_agent`, `remove_third_party_agent`, with the same rent refund to the remover), and release a third-party agent's claim on a user (`agent_release_third_party_user`).

Adding an agent therefore grants full control over the whitelist and over every other agent except the owner.

### Third-party agents
See [Third-party agents (custodians)](#third-party-agents-custodians) under Whitelist.

### Stake Manager
The `stake_manager` authority is set to a single-signature account at contract initialization.
It is used by backend processes to adjust stakes on validators. The owner can update this authority.

### Manager
The `manager` authority of the pool can, on its own signature:
- Set deposit, referral, withdrawal and epoch fees (`SetFee`). In SPL Stake Pool v2.2.0 a new epoch or withdrawal fee only takes effect two epochs after it is set, and a withdrawal fee can rise by at most half again, and by at most 0.5 percentage points, per change; a new referral fee takes effect at once, as does a new SOL deposit fee, which can be anything up to 100%, and since deposits take no minimum mint (see Deposit sizing and pool bootstrap), it also applies to deposits already signed.
- Set the pool's funding authorities (`SetFundingAuthority`): the SOL deposit, stake deposit and SOL withdraw authorities, including unsetting them.
- Set the account that will receive fees each epoch, and hand the manager role to another key, which must co-sign (`SetManager`).
- Set the `staker` authority (`SetStaker`).

On the live pool the manager is a separate authority from the `owner` multisig, and can make any of the changes above without the owner's approval. The guarantees in this README that rest on the pool's settings (deposits go through the Staker and its whitelist, nobody can withdraw SOL from the reserve, the epoch and withdrawal fees stay non-zero, the deposit and referral fees stay zero) hold only as long as the manager key does not change those settings.

### Staker
The `staker` authority of the pool can:
- Add and remove validators.
- Adjust stake allocations on validators.

It must be set to the `staker PDA` of the Staker program, delegating control of these operations to the `owner` and `stake_manager` accounts.

### Deposit Authorities
`SOL deposit` and `Stake deposit` authorities are needed to deposit SOL and deposit stake into the pool.
They must be set to the `deposit PDA` of the Staker program, to ensure that all deposits are signed by the program, preventing direct user deposits. This holds while the pool manager keeps them set: if it unset the SOL deposit authority, anyone could call `DepositSol` directly, and if it unset the stake deposit authority, which resets it to the Stake Pool Program's default deposit PDA, anyone could call `DepositStake` directly. Either bypasses the whitelist (see Manager).

### SOL Withdrawal
The `SOL withdrawal` authority of the pool controls `WithdrawSol`, withdrawals of SOL from the pool reserve, which must be signed by it.
It is set to the Stake Pool Program's own withdraw authority PDA for the pool (`[stake_pool, "withdraw"]`, derived from the Stake Pool Program; `scripts/set-withdraw-authority.ts`), as on the live pool. Only the Stake Pool Program could sign for that address, by CPI, and it never signs a `WithdrawSol` for itself, so nobody can withdraw SOL from the reserve directly, as long as the pool manager does not repoint or unset the SOL withdraw authority (see Manager).
Our staker does not allow to withdraw SOL, users can withdraw stake directly from the pool.

---

# Build and Test

## Prerequisites

Before starting, make sure you have [rustup](https://rustup.rs/) installed. The repo pins Rust
1.89.0 in `rust-toolchain.toml` (with `rustfmt` and `clippy`), so `cargo` and `rustc` pick it up,
installing it on first use. You can verify your versions with:

```sh
rustc --version
cargo --version
```

Next, install the Solana CLI version 2.3.13:
```sh
sh -c "$(curl -sSfL https://release.anza.xyz/v2.3.13/install)"
solana --version
```

Then install the Anchor Version Manager, pinned to the 0.32.1 release (a newer avm manages the
Solana and platform-tools versions on its own), and anchor-cli version 0.32.1 (`Anchor.toml` pins
it, so the `anchor` command picks that version in this repo whatever `avm use` says):
```sh
cargo install --git https://github.com/solana-foundation/anchor --tag v0.32.1 avm --locked --force
avm install 0.32.1
avm use 0.32.1

avm --version
anchor --version
```

The tests and the operational scripts run on Node.js: version 24.22.3, the one `.nvmrc` pins and CI
uses, like the vault repos. Node 24 or newer works (`package.json` `engines`), older versions do not.
With [nvm](https://github.com/nvm-sh/nvm):
```sh
nvm install
nvm use
node --version
```

Finally, install [Bun](https://bun.sh) 1.3.1, the package manager (`curl -fsSL https://bun.sh/install | bash -s "bun-v1.3.1"`),
and [just](https://github.com/casey/just), the command runner (`brew install just`), then:
```sh
solana-keygen new --no-bip39-passphrase
just setup           # bun install --frozen-lockfile
just versions        # shows every toolchain version above
```

## Build and Run tests

`just` lists every command; the build and test ones are:
```sh
just build                   # anchor build: target/deploy, target/idl, target/types
just build devnet            # the same for devnet (see below)
just test                    # builds, then runs the whole test suite
just test-litesvm staking    # runs tests/staking.test.ts against the last build
just full-check              # cargo fmt and clippy, what CI runs
```

The two builds differ only in `STAKE_POOL_PROGRAM_ID`, the Stake Pool program the staker calls: the devnet stake
pool runs under its own deployment, `5d33x6gSAps926kRDBuM4DwXXZq3sJrVU9tsH5ReTXpE`, not `SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy`.

The tests run on [LiteSVM](https://github.com/LiteSVM/litesvm), the Solana runtime in-process: no local
validator, no deploy and no waiting for epochs.

The suites are organised by functionality, one file each, the way the vault repos do it:

| file | covers |
|---|---|
| `whitelist.test.ts` | agents, user whitelisting, third-party agents and the users they onboard |
| `setters.test.ts` | initialization, pause / unpause, ownership transfer, stake manager |
| `validators.test.ts` | staker authority, add / remove validator, validator seeds, the add_validator donation window |
| `staking.test.ts` | deposits, deposit to a specific validator, atomic third-party onboarding + deposit, increase / decrease validator stake |
| `withdrawals.test.ts` | WithdrawStake and WithdrawSol against the pool, with and without rewards |
| `stake-pool.test.ts` | the SPL pool driven directly: lifecycle, share price across an epoch, the pool token |
| `stake-seeds.test.ts` | ephemeral and transient stake seed rotation |
| `scripts.test.ts` | the transactions the operational scripts (pause / unpause, the third-party whitelisting scripts) export for Squads |

Every test runs in isolation: `beforeEach` creates a `TestContext` (`tests/litesvm/context.ts`), a fresh VM
loaded with the freshly built Staker program and the mainnet SPL Stake Pool and Token Metadata programs
from `tests/litesvm/fixtures`, with the staker initialized and, on request, a stake pool and a validator.
The context exposes the actors (owner, stake manager, pool manager, vote account), the program's
instructions, the pool's state and the epoch controls, so a test sets up exactly the state it asserts on
and nothing is shared between tests. `expectError` and `assertEvent` (`tests/litesvm/assertions.ts`)
cover the failure and event checks.

Time only moves when a test asks for it: `ctx.moveEpochForward` writes the Clock sysvar and pays staking
rewards to every delegation that was effective during the ending epoch, the way a validator does at an
epoch boundary (`tests/litesvm/provider.ts` has the details). Neither warm-up nor cool-down is modelled:
the StakeHistory stays empty, so a delegation is fully active one epoch after it is made and fully
inactive one epoch after it is deactivated. Refresh the program fixtures after a mainnet upgrade of either
program with `just dump-fixtures` and record the new checksums in `tests/litesvm/fixtures/README.md`.

## Operational scripts

The scripts in `scripts/` (whitelisting, validators, deposits, pool maintenance, authorities) each have a
`just` recipe that runs them on Node and passes the arguments on; `just` lists them by group, and a script
run without arguments prints its usage. The environment comes from `.env` (`ENV=devnet` selects devnet):
```sh
ENV=devnet just whitelist-user <user_address>
ENV=devnet just pause --multisig=<owner>      # prints the unsigned transaction for Squads
```
