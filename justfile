# Command runner for the Staker program, as in the solana-vaults programs: `just` lists the recipes.
# See https://just.systems/man/en/

set shell := ["bash", "-euo", "pipefail", "-c"]
# The recipes pass their arguments on as "$@", so an empty argument (the "" placeholder of
# increase-stake and decrease-stake) or one with spaces reaches the script as given.
set positional-arguments

# Show the available commands
default:
    @just --list

# ---------------------------------------------------------------------------- #
#                                    BUILD                                     #
# ---------------------------------------------------------------------------- #

# Build the Staker program with Anchor (target/deploy, target/idl, target/types): just build [mainnet|devnet|localnet]
[group("build")]
build +args="mainnet":
    bash scripts/bash/build.sh {{ args }}
alias b := build

# Remove the build artifacts
[group("build")]
clean:
    anchor clean

# ---------------------------------------------------------------------------- #
#                                    SETUP                                     #
# ---------------------------------------------------------------------------- #

# Install the JavaScript dependencies
[group("setup")]
setup:
    bun install --frozen-lockfile

# Show the installed toolchain versions
[group("setup")]
versions:
    @bash scripts/bash/show-versions.sh
alias v := versions

# ---------------------------------------------------------------------------- #
#                                   CHECKS                                     #
# ---------------------------------------------------------------------------- #

# Run every check CI runs
[group("checks")]
full-check: rust-check
alias fc := full-check

# Check the Rust formatting and lints
[group("checks")]
rust-check:
    cargo fmt --check
    cargo clippy --workspace --tests -- --warn clippy::all
    cargo clippy --workspace --tests --features staker/devnet -- --warn clippy::all

# Format the Rust code in place
[group("checks")]
rust-write:
    cargo fmt

# Check the TypeScript formatting (not enforced by CI yet)
[group("checks")]
prettier-check:
    bun run lint

# Format the TypeScript in place
[group("checks")]
prettier-write:
    bun run lint:fix

# ---------------------------------------------------------------------------- #
#                                    TESTS                                     #
# ---------------------------------------------------------------------------- #

# Build, then run the LiteSVM suite: `just test`, or `just test staking` for one file
[group("test")]
test *args: build
    @bash scripts/bash/test-litesvm.sh "$@"

# Run the LiteSVM suite against the last build: `just test-litesvm`, or `just test-litesvm staking` for one file
[group("test")]
test-litesvm *args:
    @bash scripts/bash/test-litesvm.sh "$@"

# Dump the mainnet programs the tests load into tests/litesvm/fixtures
[group("test")]
dump-fixtures:
    @bash scripts/bash/dump-litesvm-fixtures.sh

# ---------------------------------------------------------------------------- #
#                            OPERATIONAL SCRIPTS                               #
# ---------------------------------------------------------------------------- #
# Each recipe runs scripts/<name>.ts on Node through ts-node and passes the arguments on as given:
# `ENV=devnet just deposit carlo 1` runs `scripts/deposit.ts carlo 1` against devnet. A script run
# without arguments prints its usage.

# Staker: initialization, ownership, pause and the stake manager

# Initialize the Staker contract
[group("staker")]
init-staker *args:
    bun run ts-node scripts/init-staker.ts "$@"

# Set the new pending owner of the staker program: just set-pending-owner <new_pending_manager>
[group("staker")]
set-pending-owner *args:
    bun run ts-node scripts/set-pending-owner.ts "$@"

# Claim ownership of the staker program: just claim-ownership <pending_owner_name>
[group("staker")]
claim-ownership *args:
    bun run ts-node scripts/claim-ownership.ts "$@"

# Set the stake manager authority of the staker program: just set-stake-manager <old_stake_manager> <new_stake_manager>
[group("staker")]
set-stake-manager *args:
    bun run ts-node scripts/set-stake-manager.ts "$@"

# Check if an address is the stake manager: just is-stake-manager <address>
[group("staker")]
is-stake-manager *args:
    bun run ts-node scripts/is-stake-manager.ts "$@"

# Pause the staker, or export the transaction for Squads: just pause [--multisig=<owner>]
[group("staker")]
pause *args:
    bun run ts-node scripts/pause.ts "$@"

# Unpause the staker, or export the transaction for Squads: just unpause [--multisig=<owner>]
[group("staker")]
unpause *args:
    bun run ts-node scripts/unpause.ts "$@"

# Fetch the access info
[group("staker")]
fetch-access *args:
    bun run ts-node scripts/fetch-access.ts "$@"


# Stake pool: initialization, maintenance, fees and authorities, the TruSOL token

# Initialize the staking pool contract
[group("pool")]
init-pool *args:
    bun run ts-node scripts/init-pool.ts "$@"

# Update the state of the Stake Pool calling the UpdateValidatorListBalance and UpdateStakePoolBalance instructions
[group("pool")]
update-pool *args:
    bun run ts-node scripts/update-pool.ts "$@"

# Set the fees on the stake pool: just set-fees epoch|sol-deposit|stake-withdrawal <numerator> <denominator>
[group("pool")]
set-fees *args:
    bun run ts-node scripts/set-fees.ts "$@"

# Set the manager of the stake pool program: just set-manager <new_manager_name>
[group("pool")]
set-manager *args:
    bun run ts-node scripts/set-manager.ts "$@"

# Set the Pool "staker" authority to be the "staker" PDA of the Staker contract
[group("pool")]
set-pool-staker *args:
    bun run ts-node scripts/set-pool-staker.ts "$@"

# Set a withdraw authority for the staker
[group("pool")]
set-withdraw-authority *args:
    bun run ts-node scripts/set-withdraw-authority.ts "$@"

# Fetch the stake pool info
[group("pool")]
fetch-stake-pool *args:
    bun run ts-node scripts/fetch-stake-pool.ts "$@"

# Create the metadata for the TruSOL token
[group("pool")]
create-trusol-metadata *args:
    bun run ts-node scripts/create-trusol-metadata.ts "$@"

# Update the metadata for the TruSOL token
[group("pool")]
update-trusol-metadata *args:
    bun run ts-node scripts/update-trusol-metadata.ts "$@"


# Whitelist: agents and user statuses

# Add a new agent: just add-agent <new_agent_address>
[group("whitelist")]
add-agent *args:
    bun run ts-node scripts/add-agent.ts "$@"

# Remove an agent: just remove-agent <agent_address>
[group("whitelist")]
remove-agent *args:
    bun run ts-node scripts/remove-agent.ts "$@"

# Check if a user is an agent: just is-agent <user_address>
[group("whitelist")]
is-agent *args:
    bun run ts-node scripts/is-agent.ts "$@"

# Whitelist a user: just whitelist-user <user_address>
[group("whitelist")]
whitelist-user *args:
    bun run ts-node scripts/whitelist-user.ts "$@"

# Blacklist a user: just blacklist-user <user_address>
[group("whitelist")]
blacklist-user *args:
    bun run ts-node scripts/blacklist-user.ts "$@"

# Fetch the whitelist status of a user: just fetch-whitelist-status <user_address>
[group("whitelist")]
fetch-whitelist-status *args:
    bun run ts-node scripts/fetch-whitelist-status.ts "$@"

# Clear a user's whitelist status (sets None) as a regular agent, or export it for Squads: just clear-user-status <user_address> [--multisig=<agent>]
[group("whitelist")]
clear-user-status *args:
    bun run ts-node scripts/clear-user-status.ts "$@"

# Register a third-party (custodian) agent as a regular agent, or export it for Squads: just add-third-party-agent <agent_address> [--multisig=<agent>]
[group("whitelist")]
add-third-party-agent *args:
    bun run ts-node scripts/add-third-party-agent.ts "$@"

# Remove a third-party (custodian) agent once its users are released, or export it for Squads: just remove-third-party-agent <agent_address> [--multisig=<agent>]
[group("whitelist")]
remove-third-party-agent *args:
    bun run ts-node scripts/remove-third-party-agent.ts "$@"

# Release a third-party user claim as a regular agent, or export it for Squads: just release-third-party-user <user_address> [--multisig=<agent>]
[group("whitelist")]
release-third-party-user *args:
    bun run ts-node scripts/release-third-party-user.ts "$@"

# Set a user's status as a third-party agent, signing with its keypair: just set-third-party-user-status <agent_keypair_path> <user_address> <whitelisted|blacklisted|none>
[group("whitelist")]
set-third-party-user-status *args:
    bun run ts-node scripts/set-third-party-user-status.ts "$@"


# Validators and stake management

# Add a validator to the stake pool: just add-validator <validator_vote_account> [validator_seed]
[group("validators")]
add-validator *args:
    bun run ts-node scripts/add-validator.ts "$@"

# Remove a validator stake account from the stake pool: just remove-validator <validator_vote_account>
[group("validators")]
remove-validator *args:
    bun run ts-node scripts/remove-validator.ts "$@"

# Cleanup removed validator entries from the stake pool
[group("validators")]
cleanup-validators *args:
    bun run ts-node scripts/cleanup-validators.ts "$@"

# Increase the additional stake of a validator: just increase-stake <validator> <amount> [ephemeral_seed] [transient_seed]
[group("validators")]
increase-stake *args:
    bun run ts-node scripts/increase-stake.ts "$@"

# Decrease the additional stake of a validator: just decrease-stake <validator> <amount> [ephemeral_seed] [transient_seed]
[group("validators")]
decrease-stake *args:
    bun run ts-node scripts/decrease-stake.ts "$@"

# Fetch the list of validators in the stake pool
[group("validators")]
fetch-validators *args:
    bun run ts-node scripts/fetch-validators.ts "$@"


# Deposits and withdrawals

# Deposit SOL into the pool reserve account: just deposit <user_name> <amount>
[group("staking")]
deposit *args:
    bun run ts-node scripts/deposit.ts "$@"

# Deposit SOL into a stake account of a specific validator: just deposit-to-specific-validator <user_name> <validator> <amount>
[group("staking")]
deposit-to-specific-validator *args:
    bun run ts-node scripts/deposit-to-specific-validator.ts "$@"

# Withdraw staked SOL from a validator or the pool reserve account: just withdraw-stake <user_name> <amount> <validator>
[group("staking")]
withdraw-stake *args:
    bun run ts-node scripts/withdraw-stake.ts "$@"

# Fetch the max amount of SOL a user can withdraw based on his TruSOL balance and current share price: just fetch-max-withdraw <user_name>
[group("staking")]
fetch-max-withdraw *args:
    bun run ts-node scripts/fetch-max-withdraw.ts "$@"


# Keys

# Encode in Base58 a keypair file: just encode-keypair <keypair_path>
[group("keys")]
encode-keypair *args:
    bun run ts-node scripts/encode-keypair.ts "$@"
