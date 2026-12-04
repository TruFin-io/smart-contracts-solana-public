import * as anchor from "@coral-xyz/anchor";
import * as borsh from "borsh";
import { randomBytes } from "crypto";
import { web3, BN } from "@coral-xyz/anchor";
import { stakerProgram } from "./litesvm/bootstrap";
import { LiteSVMProvider } from "./litesvm/provider";
import { Staker } from "../target/types/staker";

import { PublicKey, Keypair, SystemProgram, Transaction, StakeProgram, TransactionInstruction, Connection } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  getAssociatedTokenAddress,
  getOrCreateAssociatedTokenAccount,
} from "@solana/spl-token";
import { StakePoolSchema, FundingType, StakePool, ValidatorListHeaderSchema, ValidatorListHeader, ValidatorStakeInfoSchema, ValidatorStakeInfo, ValidatorList, InitializeData, Fee, InitializeSchema, CreateStakePoolResponse, StakePoolAccounts, StakeStatus} from "./stake_pool/types";
import { assert } from "chai";

// Constants
export const STAKE_POOL_PROGRAM_ID = new PublicKey( "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");

// SPL Stake Pool PDA derivations for the validator-specific stake accounts.
// The ephemeral PDA is pool-global (seed only); the transient PDA is per-validator.
export function findEphemeralStakeAccount(stakePool: PublicKey, seed: number | BN): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("ephemeral"), stakePool.toBuffer(), new BN(seed).toArrayLike(Buffer, "le", 8)],
    STAKE_POOL_PROGRAM_ID
  );
  return pda;
}

export function findTransientStakeAccount(
  validatorVoteAccount: PublicKey,
  stakePool: PublicKey,
  seed: number | BN,
  stakePoolProgramId: PublicKey = STAKE_POOL_PROGRAM_ID
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("transient"),
      validatorVoteAccount.toBuffer(),
      stakePool.toBuffer(),
      new BN(seed).toArrayLike(Buffer, "le", 8),
    ],
    stakePoolProgramId
  );
  return pda;
}

// The validator seed is a u32 (SPL's `Option<NonZeroU32>`), unlike the u64 transient and ephemeral
// seeds: seed 0 adds no seed bytes, any other seed adds 4 little-endian bytes. Pass the validator
// list's `validator_seed_suffix` (see recordedValidatorSeed); a wrong address makes
// UpdateValidatorListBalance skip the validator without an error. Scripts pass the configured
// stake pool program, which is not SPL's on devnet.
export function findValidatorStakeAccount(
  validatorVoteAccount: PublicKey,
  stakePool: PublicKey,
  validatorSeed: number = 0,
  stakePoolProgramId: PublicKey = STAKE_POOL_PROGRAM_ID
): PublicKey {
  const seeds = [validatorVoteAccount.toBuffer(), stakePool.toBuffer()];
  if (validatorSeed !== 0) {
    seeds.push(new BN(validatorSeed).toArrayLike(Buffer, "le", 4));
  }
  const [pda] = PublicKey.findProgramAddressSync(seeds, stakePoolProgramId);
  return pda;
}

// Returns the entry for `validatorVoteAccount` in an already-decoded validator list; throws if the
// validator is not in the pool. Use it instead of getValidatorStakeInfo when the list is needed
// for something else too, to save a fetch.
export function findValidatorStakeInfo(
  validatorList: { validators: ValidatorStakeInfo[] },
  validatorVoteAccount: PublicKey
): ValidatorStakeInfo {
  const info = validatorList.validators.find((v: ValidatorStakeInfo) =>
    v.vote_account_address.equals(validatorVoteAccount)
  );
  if (!info) {
    throw new Error(`Validator ${validatorVoteAccount.toBase58()} not found in the validator list`);
  }
  return info;
}

// Fetches the validator list and returns the entry for `validatorVoteAccount`; throws if the
// validator is not in the pool.
export async function getValidatorStakeInfo(
  connection: Connection,
  validatorListAccount: PublicKey,
  validatorVoteAccount: PublicKey
): Promise<ValidatorStakeInfo> {
  const validatorList = await decodeValidatorListAccount(connection, validatorListAccount);
  return findValidatorStakeInfo(validatorList, validatorVoteAccount);
}

// The transient stake seed recorded in the validator list: the seed of the transient in flight,
// or of the last one merged. It is what SPL checks the transient account against in
// UpdateValidatorListBalance and RemoveValidatorFromPool.
export function recordedTransientStakeSeed(info: ValidatorStakeInfo): BN {
  return new BN(info.transient_seed_suffix.toString());
}

// The validator seed recorded in the validator list, chosen at AddValidatorToPool and fixed for the
// validator's life: the seed findValidatorStakeAccount needs to reach the validator's stake account.
export function recordedValidatorSeed(info: ValidatorStakeInfo): number {
  return info.validator_seed_suffix;
}

// Whether the validator list records transient stake in flight for this validator.
export function hasTransientStake(info: ValidatorStakeInfo): boolean {
  // borsh hands back a BN at runtime although the field is typed bigint; a string round-trip
  // works for both
  return !new BN(info.transient_stake_lamports.toString()).isZero();
}

// The transient stake seed to pass to the validator-specific instructions for this validator.
// SPL requires the recorded seed while transient stake is in flight. Once that transient has been
// merged any seed never used for this validator is valid, and it is chosen at random (like the
// ephemeral seed) so nobody can line up a poisoned address in advance: a merged transient PDA can
// be kept alive by refilling its rent (see transient_poison.test.ts), and a whitelisted depositor
// can set the recorded suffix to any value while nothing is in flight, so a predictable choice
// such as "recorded suffix + 1" would be attacker-steerable.
export function transientStakeSeedFor(info: ValidatorStakeInfo): BN {
  return hasTransientStake(info) ? recordedTransientStakeSeed(info) : randomStakeSeed();
}

// A fresh random u64 to use as a stake seed: the ephemeral seed on every call, and the transient
// seed when no transient stake is in flight. A new value per call keeps the PDA unpredictable so
// it cannot be pre-funded / poisoned ahead of time.
export function randomStakeSeed(): BN {
  return new BN(randomBytes(8));
}

// The deactivation epoch of a stake delegation that has not been deactivated.
const U64_MAX = BigInt("0xffffffffffffffff");

// Whether a merge-mode UpdateValidatorListBalance would merge this transient stake account now:
// it was activated (or, after a decrease, deactivated) in an earlier epoch. A transient activating
// or deactivating this epoch stays in flight until the next one. `data` is the account's data
// (StakeStateV2: u32 tag, 2 = Stake; delegation activation_epoch at 164, deactivation_epoch at 172).
export function isMergeableTransient(data: Buffer | undefined, epoch: number): boolean {
  if (!data || data.length < 180 || data.readUInt32LE(0) !== 2) return false;
  const activationEpoch = data.readBigUInt64LE(164);
  const deactivationEpoch = data.readBigUInt64LE(172);
  const notDeactivated = deactivationEpoch === U64_MAX;
  return (notDeactivated ? activationEpoch : deactivationEpoch) < BigInt(epoch);
}

// Whether this validator stake account is delegated and not deactivated, which the Staker requires
// before it adds stake to the validator (`ValidatorStakeNotActive`). `data` is laid out as in
// isMergeableTransient.
export function isActiveValidatorStake(data: Buffer | undefined): boolean {
  return !!data && data.length >= 180 && data.readUInt32LE(0) === 2 && data.readBigUInt64LE(172) === U64_MAX;
}

// The transient stake seed for deposit_to_specific_validator and increase_validator_stake, and the
// instructions to send before either in the same transaction (README "Ephemeral and transient
// stake seeds"):
//   - no transient stake in flight: a fresh random seed;
//   - a transient activating this epoch: the recorded seed, which SPL requires;
//   - a transient SPL could already merge, left unmerged by a `no_merge` pool update: a merge-mode
//     UpdateValidatorListBalance for this validator first, which empties the recorded seed's
//     address, and a fresh random seed, as a merged seed must never be reused. Without the merge
//     SPL refuses to add to a transient that is not activating this epoch;
//   - the same transient on a validator whose stake is deactivated: the recorded seed and nothing
//     to send first. The merge would fail in the stake program (MergeMismatch), and without it the
//     Staker rejects the deposit with its own ValidatorStakeNotActive.
// Also returns the validator list entry it read, so callers need not read the list again.
// Scripts pass the configured stake pool program, which is not SPL's on devnet.
export async function depositToValidatorSeed(
  connection: Connection,
  validatorVoteAccount: PublicKey,
  stakePoolAccount: PublicKey,
  poolWithdrawAuthority: PublicKey,
  validatorListAccount: PublicKey,
  poolReserveStakeAccount: PublicKey,
  stakePoolProgramId: PublicKey = STAKE_POOL_PROGRAM_ID
): Promise<{ transientStakeSeed: BN; prepend: TransactionInstruction[]; info: ValidatorStakeInfo }> {
  const validatorList = await decodeValidatorListAccount(connection, validatorListAccount);
  const info = findValidatorStakeInfo(validatorList, validatorVoteAccount);
  if (!hasTransientStake(info)) return { transientStakeSeed: randomStakeSeed(), prepend: [], info };

  const recordedSeed = recordedTransientStakeSeed(info);
  const transient = await connection.getAccountInfo(
    findTransientStakeAccount(validatorVoteAccount, stakePoolAccount, recordedSeed, stakePoolProgramId)
  );
  const { epoch } = await connection.getEpochInfo();
  if (!isMergeableTransient(transient?.data, epoch)) return { transientStakeSeed: recordedSeed, prepend: [], info };

  const validatorStake = await connection.getAccountInfo(
    findValidatorStakeAccount(validatorVoteAccount, stakePoolAccount, recordedValidatorSeed(info), stakePoolProgramId)
  );
  if (!isActiveValidatorStake(validatorStake?.data)) return { transientStakeSeed: recordedSeed, prepend: [], info };

  const merge = buildUpdateValidatorListBalanceIx(
    validatorVoteAccount,
    stakePoolAccount,
    poolWithdrawAuthority,
    validatorListAccount,
    poolReserveStakeAccount,
    recordedSeed,
    recordedValidatorSeed(info),
    false,
    validatorList.validators.indexOf(info),
    stakePoolProgramId
  );
  return { transientStakeSeed: randomStakeSeed(), prepend: [merge], info };
}

export { getEvent } from "./litesvm/events";

// Initializes the Staker program through `provider`'s wallet and returns its client.
export async function initStaker(
  provider: LiteSVMProvider,
  owner: PublicKey,
  stakeManager: PublicKey
): Promise<anchor.Program<Staker>> {
  const program = stakerProgram(provider);

  await program.methods.initializeStaker().accounts({
    ownerInfo: owner,
    stakeManagerInfo: stakeManager,
  }).rpc();

  return program;
}
 
// Simulates `tx`, signed by `feePayer` and `signers`, and asserts it fails with a log line
// containing `needle`. Simulating leaves the chain untouched and exposes the CPI logs, which is
// where SPL and the system program explain the failure.
export async function simulateExpectingLog(
  connection: Connection,
  tx: Transaction,
  feePayer: Keypair,
  signers: Keypair[],
  needle: string,
  label: string
) {
  tx.feePayer = feePayer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(feePayer, ...signers);
  const sim = await connection.simulateTransaction(tx);
  assert.ok(sim.value.err, `${label}: expected the transaction to fail`);
  const logs = sim.value.logs ?? [];
  assert.isTrue(
    logs.some((l) => l.includes(needle)),
    `${label}: expected a log containing "${needle}", got:\n${logs.join("\n")}`
  );
}

export async function getStakePool(connection: anchor.web3.Connection, stakePoolPubkey: anchor.web3.PublicKey): Promise<StakePool> {
  const stakePoolAccountInfo = await connection.getAccountInfo(stakePoolPubkey);
  const stakePool = borsh.deserializeUnchecked(
    StakePoolSchema,
    StakePool,
    stakePoolAccountInfo.data.subarray(0, 664) 
  );

  return stakePool;
}

export type StakePoolFees = {
  epochFee: { numerator: number; denominator: number };
  withdrawalFee: { numerator: number; denominator: number };
  depositFee: { numerator: number; denominator: number };
};

const DEFAULT_STAKE_POOL_FEES: StakePoolFees = {
  epochFee: { numerator: 2, denominator: 100 },
  withdrawalFee: { numerator: 1, denominator: 100 },
  depositFee: { numerator: 1, denominator: 100 },
};

// Creates an SPL stake pool paid for by `provider`'s wallet: `managerKeypair` is its manager,
// `stakerKeypair` its initial staker authority, and the Staker program's deposit PDA its SOL
// deposit authority, so only the program can deposit into it.
export type CreateStakePoolOptions = {
  /** Size of the validator list (default 1). */
  maxValidators?: number;
  /** Make the Staker program's deposit PDA the pool's SOL deposit authority (default true). */
  depositAuthority?: boolean;
  /** Make the pool's withdraw authority PDA its SOL withdraw authority (default true). */
  solWithdrawAuthority?: boolean;
};

export async function createStakePool(
  provider: LiteSVMProvider,
  stakerProgramId: PublicKey,
  managerKeypair: Keypair,
  stakerKeypair: Keypair,
  fees: StakePoolFees = DEFAULT_STAKE_POOL_FEES,
  options: CreateStakePoolOptions = {},
): Promise<CreateStakePoolResponse> {
  const connection = provider.connection;
  const wallet = provider.wallet as anchor.Wallet;

  const MAX_VALIDATORS = options.maxValidators ?? 1;

  // Generate pool keypairs
  const stakePoolKeypair = Keypair.generate();
  const validatorListKeypair = Keypair.generate();
  const reserveStakeKeypair = Keypair.generate();

  // derive the pool deposit authority (PDA)
  const [poolDepositAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("deposit")],
    stakerProgramId
  );

  // derive the pool withdraw authority (PDA)
  const [poolWithdrawAuthority] = PublicKey.findProgramAddressSync(
    [stakePoolKeypair.publicKey.toBuffer(), Buffer.from("withdraw")],
    STAKE_POOL_PROGRAM_ID
  );

  // create the pool token mint
  const poolMint = await createMint(
    connection,
    wallet.payer,
    poolWithdrawAuthority, // Mint authority must be set as the withdraw authority PDA
    null, // Freeze authority
    9 // Decimals
  );

  // create the manager's associated token account that will collect fees
  const feesTokenAccount = await getOrCreateAssociatedTokenAccount(
    connection,
    wallet.payer, // payer of the transaction and initialization fees
    poolMint,
    managerKeypair.publicKey // owner who Fee token account who will receive the fees (manager)
  );

  // Calculate rent-exempt balances
  const validatorListSize = 4 + 5 + 73 * MAX_VALIDATORS;  // 73 bytes for each ValidatorStakeInfo + header
  const validatorListRent = await connection.getMinimumBalanceForRentExemption(validatorListSize);
  const stakePoolAccountRent = await connection.getMinimumBalanceForRentExemption(8 + 656);
  const reserveStakeRent = await provider.connection.getMinimumBalanceForRentExemption(StakeProgram.space);

  // build transaction to create accounts
  const transaction = new Transaction().add(
    // Create Stake Pool account
    SystemProgram.createAccount({
      fromPubkey: wallet.publicKey,
      newAccountPubkey: stakePoolKeypair.publicKey,
      space: 8 + 656, // std::mem::size_of::<StakePool>() gives 656
      lamports: stakePoolAccountRent,
      programId: STAKE_POOL_PROGRAM_ID,
    }),
    // Create Validator List account
    SystemProgram.createAccount({
      fromPubkey: wallet.publicKey,
      newAccountPubkey: validatorListKeypair.publicKey,
      space: validatorListSize,
      lamports: validatorListRent,
      programId: STAKE_POOL_PROGRAM_ID,
    }),
    // Create Reserve Stake account
    StakeProgram.createAccount({
      fromPubkey: wallet.publicKey,
      stakePubkey: reserveStakeKeypair.publicKey,
      lamports: reserveStakeRent,
      authorized: {
        staker: poolWithdrawAuthority,
        withdrawer: poolWithdrawAuthority,
      },
      lockup: {
        custodian: PublicKey.default,
        epoch: 0,
        unixTimestamp: 0,
      },
    })
  );

  // send create accounts transaction
  await provider.sendAndConfirm(transaction, [
    stakePoolKeypair,
    validatorListKeypair,
    reserveStakeKeypair,
    wallet.payer
  ], {
    commitment: "confirmed",
  });

  // Construct the Initialize instruction
  const instructionData = new InitializeData({
    instruction: 0, // Instruction index for `Initialize`
    fee: new Fee(fees.epochFee),
    withdrawalFee: new Fee(fees.withdrawalFee),
    depositFee: new Fee(fees.depositFee),
    referralFee: 0, // no deposit fee goes to referrer
    maxValidators: MAX_VALIDATORS,
  });

  const data = Buffer.from(borsh.serialize(InitializeSchema, instructionData));

  const initializeIx = new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      { pubkey: stakePoolKeypair.publicKey, isSigner: true, isWritable: true }, // Stake pool account
      { pubkey: managerKeypair.publicKey, isSigner: true, isWritable: false }, // Manager
      { pubkey: stakerKeypair.publicKey, isSigner: true, isWritable: false }, // Staker
      { pubkey: poolWithdrawAuthority, isSigner: false, isWritable: false }, // Withdraw authority
      { pubkey: validatorListKeypair.publicKey, isSigner: false, isWritable: true }, // Validator list
      { pubkey: reserveStakeKeypair.publicKey, isSigner: false, isWritable: false }, // Reserve stake
      { pubkey: poolMint, isSigner: false, isWritable: true }, // Pool token mint
      { pubkey: feesTokenAccount.address, isSigner: false, isWritable: true }, // Manager's pool token account to receive fees
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, // Token program
      // (Optional) deposit authority that must sign all deposits
      ...(options.depositAuthority !== false ? [{ pubkey: poolDepositAuthority, isSigner: false, isWritable: false }] : []),
    ],
    data,
  });

  // Add the instruction to a transaction
  const initTransaction = new Transaction().add(initializeIx);
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  initTransaction.recentBlockhash = blockhash;
  initTransaction.feePayer = wallet.publicKey;

  initTransaction.sign(stakePoolKeypair, managerKeypair, stakerKeypair);

  // Send and confirm the transaction
  const txHash = await provider.sendAndConfirm(initTransaction, [
    stakePoolKeypair,
    managerKeypair,
    stakerKeypair
  ], {
    commitment: "confirmed",
  });

  const stakePool = await getStakePool(connection, stakePoolKeypair.publicKey);

  // make the pool's withdraw authority PDA its SOL withdraw authority, closing WithdrawSol to users
  if (options.solWithdrawAuthority !== false) {
    const setFundingAuthorityIx = new TransactionInstruction({
      programId: STAKE_POOL_PROGRAM_ID,
      keys: [
        { pubkey: stakePoolKeypair.publicKey, isSigner: false, isWritable: true }, // Stake pool account
        { pubkey: managerKeypair.publicKey, isSigner: true, isWritable: false }, // Manager
        { pubkey: poolWithdrawAuthority, isSigner: false, isWritable: false }, // Withdraw authority
      ],
      data: Buffer.concat([
        Buffer.from(Uint8Array.of(15)), // Instruction index for SetFundingAuthority
        Buffer.from(Uint8Array.of(FundingType.SolWithdraw)), // Enum variant as u8
      ]),
    });
    await provider.sendAndConfirm(new Transaction().add(setFundingAuthorityIx), [managerKeypair], {
      commitment: "confirmed",
    });
  }

  return {
    stakePool: stakePool,
    accounts: {
      stakePoolAccount: stakePoolKeypair.publicKey,
      validatorListAccount: validatorListKeypair.publicKey,
      reserveStakeAccount: reserveStakeKeypair.publicKey,
      poolMintAccount: poolMint,
      feesTokenAccount: feesTokenAccount.address,
      depositAuthorityAccount: poolDepositAuthority,
      withdrawAuthorityAccount: poolWithdrawAuthority,
    }

  } as CreateStakePoolResponse;
}

export async function addUserToWhitelist(program: anchor.Program<Staker>, user: PublicKey) {
  const tx = await program.methods
    .addUserToWhitelist(user)
    .rpc();

  assert.ok(tx);

}

export async function getStakePoolSharePrice(
  connection: Connection,
  stakePoolPubkey: PublicKey
): Promise<number> {

  const stakePool = await getStakePool(connection, stakePoolPubkey);

  const totalLamports = new anchor.BN(stakePool.totalLamports.toString()).toNumber();
  const poolTokenSupply = new anchor.BN(stakePool.poolTokenSupply.toString()).toNumber();

  if (poolTokenSupply === 0) {
    throw new Error("Pool token supply is zero");
  }

  return totalLamports / poolTokenSupply;
}

// Builds the SPL UpdateValidatorListBalance instruction for a single validator. The stake accounts
// are derived from `transientStakeSeed` and `validatorSeed`, which must be the validator list's
// `transient_seed_suffix` and `validator_seed_suffix`: SPL skips the (validator, transient) pair
// otherwise.
export function buildUpdateValidatorListBalanceIx(
  validatorVoteAccount: PublicKey,
  stakePoolAccount: PublicKey,
  poolWithdrawAuthority: PublicKey,
  validatorListAccount: PublicKey,
  poolReserveStakeAccount: PublicKey,
  transientStakeSeed: number | BN,
  validatorSeed: number = 0,
  noMerge: boolean = false, // false: merge matured transient stake accounts
  startIndex: number = 0, // the validator's index in the validator list
  stakePoolProgramId: PublicKey = STAKE_POOL_PROGRAM_ID
): TransactionInstruction {
  const transientStakeAccount = findTransientStakeAccount(
    validatorVoteAccount,
    stakePoolAccount,
    transientStakeSeed,
    stakePoolProgramId
  );
  const validatorStakeAccount = findValidatorStakeAccount(validatorVoteAccount, stakePoolAccount, validatorSeed, stakePoolProgramId);

  // serialize UpdateValidatorListBalance instruction data
  const instructionData = Buffer.concat([
    Buffer.from(Uint8Array.of(6)), // Instruction index for UpdateValidatorListBalance
    Buffer.from(new Uint32Array([startIndex]).buffer), // start_index as u32 (little-endian)
    Buffer.from(Uint8Array.of(noMerge ? 1 : 0)), // no_merge as bool
  ]);

  return new TransactionInstruction({
    programId: stakePoolProgramId,
    keys: [
      { pubkey: stakePoolAccount, isSigner: false, isWritable: true }, // Stake pool
      { pubkey: poolWithdrawAuthority, isSigner: false, isWritable: false }, // Withdraw authority PDA
      { pubkey: validatorListAccount, isSigner: false, isWritable: true }, // Validator list
      { pubkey: poolReserveStakeAccount, isSigner: false, isWritable: true }, // Reserve stake account
      { pubkey: web3.SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false }, // Clock sysvar
      { pubkey: web3.SYSVAR_STAKE_HISTORY_PUBKEY, isSigner: false, isWritable: false }, // Stake history 
      { pubkey: StakeProgram.programId, isSigner: false, isWritable: false }, // Stake config
      // add validator stake and transient accounts for all the validators to be updated (in our test, we only have one validator)
      { pubkey: validatorStakeAccount, isSigner: false, isWritable: true }, // Validator stake account
      { pubkey: transientStakeAccount, isSigner: false, isWritable: true }, // Transient stake account
    ],
    data: instructionData,
  });
}

// Sends UpdateValidatorListBalance for a single validator. A seed that is not given is read from
// the validator list (`transient_seed_suffix`, `validator_seed_suffix`), which is what SPL checks
// the stake accounts against, so callers do not need to track them; this throws if the validator
// has no entry in the list (e.g. after CleanupRemovedValidatorEntries), so pass both seeds
// explicitly in that case.
export async function updateValidatorListBalance(
  provider: LiteSVMProvider,
  validatorVoteAccount: PublicKey,
  stakePoolAccount: PublicKey,
  poolWithdrawAuthority: PublicKey,
  validatorListAccount: PublicKey,
  poolReserveStakeAccount: PublicKey,
  transientStakeSeed?: number | BN,
  validatorSeed?: number
) {
  if (transientStakeSeed === undefined || validatorSeed === undefined) {
    const info = await getValidatorStakeInfo(provider.connection, validatorListAccount, validatorVoteAccount);
    transientStakeSeed ??= recordedTransientStakeSeed(info);
    validatorSeed ??= recordedValidatorSeed(info);
  }

  const updateValidatorListBalanceIx = buildUpdateValidatorListBalanceIx(
    validatorVoteAccount,
    stakePoolAccount,
    poolWithdrawAuthority,
    validatorListAccount,
    poolReserveStakeAccount,
    transientStakeSeed,
    validatorSeed
  );

  // send the UpdateValidatorListBalance transaction
  const transaction = new Transaction().add(updateValidatorListBalanceIx);
  const { blockhash } = await provider.connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = blockhash;
  transaction.feePayer = provider.publicKey;

  const txHash = await provider.sendAndConfirm(transaction, [], {
    commitment: "confirmed",
  });
  assert.ok(txHash);
}

export async function updatePoolStakeBalance(
  provider: LiteSVMProvider,
  stakePoolAccount: PublicKey,
  poolWithdrawAuthority: PublicKey,
  validatorListAccount: PublicKey,
  poolReserveStakeAccount: PublicKey,
  poolMintAccount: PublicKey,
  feeAccount: PublicKey,
) {
  // Construct the UpdateStakePoolBalance instruction
  const updateStakePoolBalanceIx = new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      { pubkey: stakePoolAccount, isSigner: false, isWritable: true }, // Stake pool
      { pubkey: poolWithdrawAuthority, isSigner: false, isWritable: false }, // Withdraw authority PDA
      { pubkey: validatorListAccount, isSigner: false, isWritable: true }, // Validator list
      { pubkey: poolReserveStakeAccount, isSigner: false, isWritable: false }, // Reserve stake account
      { pubkey: feeAccount, isSigner: false, isWritable: true }, // Fee account
      { pubkey: poolMintAccount, isSigner: false, isWritable: true }, // Pool mint
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }, // Token program
    ],
    data: Buffer.from(Uint8Array.of(7)), // Instruction index for UpdateStakePoolBalance
  });

  // Send the UpdateStakePoolBalance transaction
  const transaction = new Transaction().add(updateStakePoolBalanceIx);
  const { blockhash } = await provider.connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = blockhash;
  transaction.feePayer = provider.publicKey;

  const txHash = await provider.sendAndConfirm(transaction, [], {
    commitment: "confirmed",
  });

  assert.ok(txHash);
}

export async function deposit(
  connection: Connection,
  program: anchor.Program<Staker>,
  sender: anchor.Wallet,
  accounts: StakePoolAccounts,
  depositAmount: BN
) {

  // get sender's ata
  const senderATA = await getAssociatedTokenAddress(
    accounts.poolMintAccount,
    sender.publicKey,
  );

  // create sender's ata if it doesn't exist
  const accountInfo = await connection.getAccountInfo(senderATA);
  if (!accountInfo) {
    await createAssociatedTokenAccount(
      connection,
      sender.payer, // payer
      accounts.poolMintAccount,
      sender.payer.publicKey, // owner
    );
  }

  // send the deposit transaction
  const tx = await program.methods.deposit(depositAmount)
    .accounts({
      user: sender.publicKey,
      stakePool: accounts.stakePoolAccount,
      depositAuthority: accounts.depositAuthorityAccount,
      withdrawAuthority: accounts.withdrawAuthorityAccount,
      poolReserve: accounts.reserveStakeAccount,
      userPoolTokenAccount: senderATA,
      feeTokenAccount: accounts.feesTokenAccount,
      poolMint: accounts.poolMintAccount,
      referralFeeTokenAccount: accounts.feesTokenAccount,
      validatorList: accounts.validatorListAccount,
    })
    .signers([sender.payer])
    .rpc();

  assert.ok(tx);

  return tx;
}

export async function decodeValidatorListAccount(connection, validatorListPubkey) {
  // Fetch the Validator List account
  const accountInfo = await connection.getAccountInfo(validatorListPubkey);
  if (!accountInfo) {
    throw new Error("Validator List account not found");
  }

  // deserialize the header
  const data = accountInfo.data;
  const header = borsh.deserialize(
    ValidatorListHeaderSchema,
    ValidatorListHeader,
    data.slice(0, 5) // First 5 bytes for ValidatorListHeader
  );

  // fetch how many validators are in the array 
  const numValidators = new DataView(data.buffer, data.byteOffset + 5, 4).getUint32(0, true);

  // deserialize the validators array
  const validators = [];
  const validatorSize = 73; // size of each ValidatorStakeInfo struct
  const validatorsData = data.slice(5 + 4); // Skip the header (5 bytes) + vec length (4 bytes)

  for (let i = 0; i < numValidators; i++) {
    const start = i * validatorSize;
    const end = start + validatorSize;
    if (start >= validatorsData.length) break;

    const validator = borsh.deserialize(
      ValidatorStakeInfoSchema,
      ValidatorStakeInfo,
      validatorsData.slice(start, end)
    );
    
    // if the vote account address is not the default, add it to the list
    if (validator.vote_account_address.toBase58() !== "11111111111111111111111111111111") {
      validators.push(validator);
    } 
  }

  return new ValidatorList({ header, validators });
}

// ---------------------------------------------------------------------------------------------
// SPL Stake Pool instruction builders shared by the staking, withdrawal and pool tests. The
// account order follows the SPL program; see solana-program/stake-pool instruction.rs.
// ---------------------------------------------------------------------------------------------

const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });

/** `SetStaker` (13): the manager hands the pool's staker authority to `newStaker`. */
export function buildSetStakerIx(stakePool: PublicKey, manager: PublicKey, newStaker: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [meta(stakePool, true), meta(manager, false, true), meta(newStaker)],
    data: Buffer.from(Uint8Array.of(13)),
  });
}

/**
 * `DepositSol` (14) straight into the pool, bypassing the Staker program. `solDepositAuthority`
 * is the optional trailing account; a pool with a deposit authority needs it to sign.
 */
export function buildDepositSolIx(
  accounts: StakePoolAccounts,
  user: PublicKey,
  userPoolTokenAccount: PublicKey,
  lamports: number | BN,
  solDepositAuthority?: { pubkey: PublicKey; isSigner: boolean }
): TransactionInstruction {
  const keys = [
    meta(accounts.stakePoolAccount, true),
    meta(accounts.withdrawAuthorityAccount),
    meta(accounts.reserveStakeAccount, true),
    meta(user, true, true),
    meta(userPoolTokenAccount, true),
    meta(accounts.feesTokenAccount, true), // fee account
    meta(accounts.feesTokenAccount, true), // referral fee account
    meta(accounts.poolMintAccount, true),
    meta(SystemProgram.programId),
    meta(TOKEN_PROGRAM_ID),
  ];
  if (solDepositAuthority) keys.push(meta(solDepositAuthority.pubkey, true, solDepositAuthority.isSigner));
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys,
    data: Buffer.concat([Buffer.from(Uint8Array.of(14)), new BN(lamports).toArrayLike(Buffer, "le", 8)]),
  });
}

/** `WithdrawSol` (16): burns `poolTokens` from `userPoolTokenAccount` and pays SOL from the reserve to `user`. */
export function buildWithdrawSolIx(
  accounts: StakePoolAccounts,
  user: PublicKey,
  userPoolTokenAccount: PublicKey,
  poolTokens: number | BN,
  solWithdrawAuthority?: { pubkey: PublicKey; isSigner: boolean }
): TransactionInstruction {
  const keys = [
    meta(accounts.stakePoolAccount, true),
    meta(accounts.withdrawAuthorityAccount),
    meta(user, false, true), // user transfer authority
    meta(userPoolTokenAccount, true),
    meta(accounts.reserveStakeAccount, true),
    meta(user, true), // account receiving the SOL
    meta(accounts.feesTokenAccount, true),
    meta(accounts.poolMintAccount, true),
    meta(web3.SYSVAR_CLOCK_PUBKEY),
    meta(web3.SYSVAR_STAKE_HISTORY_PUBKEY),
    meta(StakeProgram.programId),
    meta(TOKEN_PROGRAM_ID),
  ];
  if (solWithdrawAuthority) keys.push(meta(solWithdrawAuthority.pubkey, false, solWithdrawAuthority.isSigner));
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys,
    data: Buffer.concat([Buffer.from(Uint8Array.of(16)), new BN(poolTokens).toArrayLike(Buffer, "le", 8)]),
  });
}

/**
 * `WithdrawStake` (10): burns `poolTokens` and splits the matching stake out of `stakeToSplit`
 * (the reserve or a validator stake account) into `destinationStake`, authorized to `user`.
 */
export function buildWithdrawStakeIx(
  accounts: StakePoolAccounts,
  stakeToSplit: PublicKey,
  destinationStake: PublicKey,
  user: PublicKey,
  userPoolTokenAccount: PublicKey,
  poolTokens: number | BN
): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      meta(accounts.stakePoolAccount, true),
      meta(accounts.validatorListAccount, true),
      meta(accounts.withdrawAuthorityAccount),
      meta(stakeToSplit, true),
      meta(destinationStake, true),
      meta(user), // new stake authority
      meta(user, false, true), // user transfer authority
      meta(userPoolTokenAccount, true),
      meta(accounts.feesTokenAccount, true),
      meta(accounts.poolMintAccount, true),
      meta(web3.SYSVAR_CLOCK_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(StakeProgram.programId),
    ],
    data: Buffer.concat([Buffer.from(Uint8Array.of(10)), new BN(poolTokens).toArrayLike(Buffer, "le", 8)]),
  });
}

/** `AddValidatorToPool` (1), signed by the pool's staker authority; `seed` 0 means no seed suffix. */
export function buildAddValidatorToPoolIx(
  accounts: StakePoolAccounts,
  staker: PublicKey,
  validatorVoteAccount: PublicKey,
  seed: number = 0
): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      meta(accounts.stakePoolAccount, true),
      meta(staker, false, true),
      meta(accounts.reserveStakeAccount, true),
      meta(accounts.withdrawAuthorityAccount),
      meta(accounts.validatorListAccount, true),
      meta(findValidatorStakeAccount(validatorVoteAccount, accounts.stakePoolAccount, seed), true),
      meta(validatorVoteAccount),
      meta(web3.SYSVAR_RENT_PUBKEY),
      meta(web3.SYSVAR_CLOCK_PUBKEY),
      meta(web3.SYSVAR_STAKE_HISTORY_PUBKEY),
      meta(new PublicKey("StakeConfig11111111111111111111111111111111")),
      meta(SystemProgram.programId),
      meta(StakeProgram.programId),
    ],
    data: Buffer.from(Uint8Array.of(1, ...new Uint8Array(new Uint32Array([seed]).buffer))),
  });
}

/** The classic `IncreaseValidatorStake` (4), without an ephemeral account, signed by the pool's staker authority. */
export function buildIncreaseValidatorStakeIx(
  accounts: StakePoolAccounts,
  staker: PublicKey,
  validatorVoteAccount: PublicKey,
  lamports: number | BN,
  transientStakeSeed: number | BN
): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      meta(accounts.stakePoolAccount, true),
      meta(staker, false, true),
      meta(accounts.withdrawAuthorityAccount),
      meta(accounts.validatorListAccount, true),
      meta(accounts.reserveStakeAccount, true),
      meta(findTransientStakeAccount(validatorVoteAccount, accounts.stakePoolAccount, transientStakeSeed), true),
      meta(findValidatorStakeAccount(validatorVoteAccount, accounts.stakePoolAccount)),
      meta(validatorVoteAccount),
      meta(web3.SYSVAR_CLOCK_PUBKEY),
      meta(web3.SYSVAR_RENT_PUBKEY),
      meta(web3.SYSVAR_STAKE_HISTORY_PUBKEY),
      meta(new PublicKey("StakeConfig11111111111111111111111111111111")),
      meta(SystemProgram.programId),
      meta(StakeProgram.programId),
    ],
    data: Buffer.concat([
      Buffer.from(Uint8Array.of(4)),
      new BN(lamports).toArrayLike(Buffer, "le", 8),
      new BN(transientStakeSeed).toArrayLike(Buffer, "le", 8),
    ]),
  });
}

/** `UpdateStakePoolBalance` (7), permissionless: folds the validator list balances into the pool. */
export function buildUpdateStakePoolBalanceIx(accounts: StakePoolAccounts): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [
      meta(accounts.stakePoolAccount, true),
      meta(accounts.withdrawAuthorityAccount),
      meta(accounts.validatorListAccount, true),
      meta(accounts.reserveStakeAccount),
      meta(accounts.feesTokenAccount, true),
      meta(accounts.poolMintAccount, true),
      meta(TOKEN_PROGRAM_ID),
    ],
    data: Buffer.from(Uint8Array.of(7)),
  });
}

/** `CleanupRemovedValidatorEntries` (8), permissionless. */
export function buildCleanupRemovedValidatorEntriesIx(accounts: StakePoolAccounts): TransactionInstruction {
  return new TransactionInstruction({
    programId: STAKE_POOL_PROGRAM_ID,
    keys: [meta(accounts.stakePoolAccount), meta(accounts.validatorListAccount, true)],
    data: Buffer.from(Uint8Array.of(8)),
  });
}

export function stakeStatusToString(status: StakeStatus): string {
    switch (status) {
        case StakeStatus.Active:
            return "Active";
        case StakeStatus.DeactivatingTransient: 
            return "DeactivatingTransient";
        case StakeStatus.ReadyForRemoval:
            return "ReadyForRemoval";
        case StakeStatus.DeactivatingValidator:
            return "DeactivatingValidator";
        case StakeStatus.DeactivatingAll:
            return "DeactivatingAll";
    }
}