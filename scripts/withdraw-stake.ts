import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, BN, Wallet, web3 } from "@coral-xyz/anchor";
import { getAssociatedTokenAddress, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, StakeProgram, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import {
  decodeValidatorListAccount,
  findValidatorStakeAccount,
  findValidatorStakeInfo,
  getStakePool,
  recordedTransientStakeSeed,
  recordedValidatorSeed,
} from "../tests/helpers";
import { StakePool, StakeStatus } from "../tests/stake_pool/types";
import { getConnection, getStakePoolAccount, getStakePoolProgramId } from "./utils";

// Get the Solana connection
const connection = getConnection();

// get config variables
const stake_pool_program_id = new PublicKey(getStakePoolProgramId());
const stake_pool_account = new PublicKey(getStakePoolAccount());

const owner_keypair = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(fs.readFileSync(`${process.cwd()}/accounts/owner.json`, "utf-8")))
);

// Configure the Solana connection and Anchor provider
const provider = new AnchorProvider(connection, new Wallet(owner_keypair), { commitment: "confirmed" });
anchor.setProvider(provider);

// A script to withdraw staked SOL from a validator or the pool reserve account.
// usage: just withdraw-stake <user_name> <amount> <validator>
//   e.g. just withdraw-stake carlo 1 FwR3PbjS5iyqzLiLugrBqKSa5EKZ4vK9SKs7eQXtT59f
// Args:
// <user_name> : name of the user json keypair file in the user home dir (e.g. ~/.config/solana/carlo.json)
// <amount> : the amount of SOL to withdraw
// <validator> : the validator vote account to withdraw from.

async function main() {

  // parse arguments
  const args = process.argv.slice(2);

  const username = args.length === 3 && args[0];
  if (!username) {
    console.error("Usage: just withdraw-stake <user_name> <amount> <validator>");
    process.exit(1);
  }

  // the TruSOL amount to withdraw
  const truSolWithdrawAmount = args.length === 3 && new BN(Number(args[1]) * LAMPORTS_PER_SOL);
  if (!truSolWithdrawAmount) {
    console.error("Usage: just withdraw-stake <user_name> <amount> <validator>");
    process.exit(1);
  }

  const validatorVoteAccount = args.length === 3 && new PublicKey(args[2])
  if (!validatorVoteAccount) {
    console.error("Usage: just withdraw-stake <user_name> <amount> <validator>");
    process.exit(1);
  }

  // get user keypair
  const user_keypair_file = `${os.homedir()}/.config/solana/${username}.json`;
  if (!fs.existsSync(user_keypair_file)) {
    console.error(`Keypair file ${username}.json not found under ${os.homedir()}/.config/solana/`);
    process.exit(1);
  }
  const user = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(user_keypair_file, "utf-8")))
  );

  // fetch the stake pool and calculate the share price
  const stakePool = await getStakePool(connection, stake_pool_account);
  const totalLamports = new anchor.BN(stakePool.totalLamports.toString()).toNumber();
  const poolTokenSupply = new anchor.BN(stakePool.poolTokenSupply.toString()).toNumber();
  const sharePrice = Math.floor(totalLamports * 1e9 / poolTokenSupply) / 1e9;
  console.log("Share price:", sharePrice);

  // calculate the expected SOL that will be withdrawn
  const expectedSOL = Math.round(truSolWithdrawAmount.toNumber() * sharePrice) ;
  console.log(`Withdrawing ${truSolWithdrawAmount} TruSOL. Expecting to withdraw ${expectedSOL} staked SOL`);

  // check that the expected SOL is above the minimum withdrawal amount required by the new stake account
  // that will be created to receive the withdrawn stake
  const { required: minLamportsOnStakeAccount } = await getStakeAccountMinimums(connection, stakePool);
  
  // withdrawal fees as a percentage
  const feePrecision = 1e4;
  const stakeWithdrawalFee = Number(
    BigInt(feePrecision) * stakePool.stakeWithdrawalFee.numerator / stakePool.stakeWithdrawalFee.denominator
  ) / feePrecision;

  console.log(`Stake Withdrawal Fee percentage: ${Number(stakeWithdrawalFee * 100)}%`);  // 1% in devnet 0.1% in devnet

  // add the expected fees to the `minLamportsOnStakeAccount` to ensure the min lamports requirement in the stake account is fulfilled
  // after the fees are deducted by the pool from the amount withdrawn.
  const minSolWithdrawalBeforeFees = Math.round(minLamportsOnStakeAccount  + (stakeWithdrawalFee * minLamportsOnStakeAccount));
  
  console.log("Expected fee:", Math.round(expectedSOL * stakeWithdrawalFee), "lamports");
  console.log("Min SOL to leave on stake account:", minLamportsOnStakeAccount);
  console.log("Min SOL to withdraw (before fees):", minSolWithdrawalBeforeFees);

  if (expectedSOL < minSolWithdrawalBeforeFees) {
    const minTruSOLBeforeFees = Math.round(minSolWithdrawalBeforeFees / sharePrice);

    console.error("Withdraw amount too low");
    console.error("Expected SOL: ", expectedSOL, `${expectedSOL / LAMPORTS_PER_SOL} SOL`);
    console.error("Min SOL withdrawal (before fees):", minSolWithdrawalBeforeFees, `${minSolWithdrawalBeforeFees / LAMPORTS_PER_SOL} SOL`);
    console.error("Min TruSOL withdrawal (before fees):", minTruSOLBeforeFees, `${Math.round(minTruSOLBeforeFees) / LAMPORTS_PER_SOL} TruSOL`);
    process.exit(1);
  }

  // find the stake account to withdraw from.
  const stakeAccountToSplit = await getStakeAccountToSplit(
      connection,
      stakePool,
      stake_pool_account,
      stake_pool_program_id,
      validatorVoteAccount,
      expectedSOL,
      sharePrice
    );

  if (!stakeAccountToSplit) {
    console.error("No stake account to split found.");
    process.exit(1);
  }

  // generate a new stake account to receive the withdrawn stake
  const newStakeAccount = web3.Keypair.generate();

  // instruction to create the new stake account
  let stakeAccountRent = await provider.connection.getMinimumBalanceForRentExemption(StakeProgram.space);
  const createAccountIx = SystemProgram.createAccount({
    fromPubkey: user.publicKey,
    newAccountPubkey: newStakeAccount.publicKey,
    lamports: stakeAccountRent,
    space: StakeProgram.space,
    programId: StakeProgram.programId,
  });

  // derive the user's TruSOL ATA
  const userPoolTokenATA = await getAssociatedTokenAddress(
    stakePool.poolMint,
    user.publicKey // Owner (user)
  );

  // derive the withdraw authority (PDA)
  const [poolWithdrawAuthorityPDA] = PublicKey.findProgramAddressSync(
    [stake_pool_account.toBuffer(), Buffer.from("withdraw")],
    stake_pool_program_id
  );

  // construct the WithdrawSol instruction
  const withdrawStakeIx = new TransactionInstruction({
    programId: stake_pool_program_id,
    keys: [
      {
        pubkey: stake_pool_account,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: stakePool.validatorList,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: poolWithdrawAuthorityPDA,
        isSigner: false,
        isWritable: false,
      }, // Stake pool withdraw authority
      {
        pubkey: stakeAccountToSplit,
        isSigner: false,
        isWritable: true,
      }, // Validator stake, validator transient account, or pool reserve account to split
      {
        pubkey: newStakeAccount.publicKey,
        isSigner: false,
        isWritable: true,
      },
      { pubkey: user.publicKey, isSigner: false, isWritable: false },
      { pubkey: user.publicKey, isSigner: true, isWritable: false },
      { pubkey: userPoolTokenATA, isSigner: false, isWritable: true },
      {
        pubkey: stakePool.managerFeeAccount,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: stakePool.poolMint,
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: web3.SYSVAR_CLOCK_PUBKEY,
        isSigner: false,
        isWritable: false,
      },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: StakeProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      Buffer.from(Uint8Array.of(10)), // Instruction index for WithdrawStake
      new BN(truSolWithdrawAmount).toArrayLike(Buffer, "le", 8), // Withdraw amount of TruSOL (u64)
    ]),
  });

  // send the transaction with the instructions to create the stake account and WithdrawStake
  console.log(`Withdrawing ${Number(truSolWithdrawAmount)} TruSOL from ${validatorVoteAccount.toBase58()} to stake account ${newStakeAccount.publicKey.toBase58()}`);
  const transaction = new Transaction()
    .add(createAccountIx)
    .add(withdrawStakeIx);

  const tx = await provider.sendAndConfirm(transaction, [user, newStakeAccount]);
  console.log("Tx hash:", tx);
}

// Given a validatorVoteAccount, determines what stake account should be used in the WithdrawStake instruction to split the stake.
// Returns the stake account to split, or undefined if no suitable account is found.
//
// Mirrors the source selection of the Stake Pool Program's WithdrawStake (program v2.2.0, `process_withdraw_stake`):
//  - while any validator has withdrawable active stake, the split comes from a validator's active stake account,
//    which must keep the required minimum;
//  - otherwise, while any validator has withdrawable transient stake, or this validator has transient stake at all,
//    from this validator's transient stake account, which must keep the required minimum;
//  - otherwise from the pool reserve (the pool would also let a validator account be taken whole, which this script does not do).
// A validator has withdrawable stake when its active (or transient) lamports exceed the `withdrawable` minimum, see
// getStakeAccountMinimums.
async function getStakeAccountToSplit(
  connection: Connection,
  stakePool: StakePool,
  stake_pool_account: PublicKey,
  stake_pool_program_id: PublicKey,
  validatorVoteAccount: PublicKey,
  expectedSOL: number,
  sharePrice: number
): Promise<PublicKey | undefined> {

  // the stake accounts are the ones the validator list's seeds name, not seed 0
  const validators = await decodeValidatorListAccount(connection, stakePool.validatorList);
  const validatorInfo = findValidatorStakeInfo(validators, validatorVoteAccount);
  const validatorStakeAccount = findValidatorStakeAccount(
    validatorVoteAccount, stake_pool_account, recordedValidatorSeed(validatorInfo), stake_pool_program_id
  );
  console.log("Validator stake account:", validatorStakeAccount.toBase58());

  const transientStakeSeed = recordedTransientStakeSeed(validatorInfo);
  const [transientStakeAccount] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("transient"),
      validatorVoteAccount.toBuffer(),
      stake_pool_account.toBuffer(),
      transientStakeSeed.toArrayLike(Buffer, "le", 8),
    ],
    stake_pool_program_id
  );
  console.log("Transient stake account:", transientStakeAccount.toBase58(), "transientStakeSeed:", transientStakeSeed.toString());

  const { required, withdrawable } = await getStakeAccountMinimums(connection, stakePool);
  const isActive = (validator) => validator.status === StakeStatus.Active;
  const withdrawableActive = validators.validators.filter(
    (validator) => isActive(validator) && Number(validator.active_stake_lamports) > withdrawable
  );
  const withdrawableTransient = validators.validators.filter(
    (validator) => isActive(validator) && Number(validator.transient_stake_lamports) > withdrawable
  );

  if (withdrawableActive.length > 0) {
    // the pool splits a validator's active stake account, which must keep the required minimum
    const stakeAccountBalance = await connection.getBalance(validatorStakeAccount);
    const availableToWithdraw = stakeAccountBalance - required;
    if (expectedSOL <= availableToWithdraw) {
      console.log("Withdrawing from validator stake account:", validatorStakeAccount.toBase58());
      console.log("Validator stake account has sufficient balance to withdraw. expectedSOL:", expectedSOL, "stakeAccountBalance:", stakeAccountBalance, "required:", required);
      return validatorStakeAccount;
    }

    if (availableToWithdraw > 0) {
      const withdrawFee = Number(stakePool.stakeWithdrawalFee.numerator) / Number(stakePool.stakeWithdrawalFee.denominator);
      const maxTruSol = Math.round(availableToWithdraw * (1 + withdrawFee) / sharePrice);

      // log some withdrawal information about this validator
      console.log("Selected validator stake account has less withdrawable stake than requested.");
      console.log("stakeAccountBalance:", stakeAccountBalance, "availableToWithdraw:", availableToWithdraw, "expectedSOL:", expectedSOL, "required:", required);
      console.log(`User max withdraw: ${maxTruSol} TruSOL (${availableToWithdraw} lamports + ${withdrawFee * 100}% withdraw fee)`);
      return validatorStakeAccount;
    }

    // the pool insists on an active stake account while any validator has withdrawable active stake
    console.log("Found validators with withdrawable active stake. Withdraw from these validators first.");
    withdrawableActive.forEach((validator) => {
      console.log(`- validator: ${validator.vote_account_address.toBase58()} stake account: ${validator.active_stake_lamports} lamports`);
    });
    return undefined;
  }

  console.log("No validator holds withdrawable active stake.");

  if (withdrawableTransient.length > 0 || Number(validatorInfo.transient_stake_lamports) > 0) {
    // the pool only splits this validator's transient stake account now, which must keep the required minimum
    const transientAccountBalance = await connection.getBalance(transientStakeAccount);
    if (expectedSOL <= transientAccountBalance - required) {
      console.log("Withdrawing from transient stake account:", transientStakeAccount.toBase58());
      return transientStakeAccount;
    }

    console.log("Found validators with withdrawable transient stake. Withdraw from these validators first.");
    withdrawableTransient.forEach((validator) => {
      console.log(`- validator: ${validator.vote_account_address.toBase58()} transient stake account: ${validator.transient_stake_lamports} lamports`);
    });
    return undefined;
  }

  console.log("No validator holds withdrawable transient stake.");

  // with no withdrawable stake on any validator the pool lets the withdrawal come out of the reserve
  console.log("Withdrawing from the reserve account:", stakePool.reserveStake.toBase58());
  return stakePool.reserveStake;
}

// The stake account minimums the Stake Pool Program applies to WithdrawStake, in lamports:
//  - `required`: rent + max(minimum delegation, MINIMUM_ACTIVE_STAKE), what a validator or transient stake account must keep
//    after a split, and the least a withdrawal can be worth for the new stake account to meet the minimum delegation;
//  - `withdrawable`: required + minimum delegation + lamports per pool token. A validator holding more than this still has
//    withdrawable stake (program v2.2.0: the extra minimum delegation lets a split leave both halves at the minimum;
//    v2.1.0 had no such term).
// The minimum delegation is 1 SOL on mainnet and devnet under the Core BPF stake program.
async function getStakeAccountMinimums(connection: Connection, stakePool: StakePool): Promise<{ required: number; withdrawable: number }> {

  // Minimum amount of staked lamports required in a validator stake account to allow for merges
  // without a mismatch on credits observed
  const MINIMUM_ACTIVE_STAKE = 1_000_000;

  const stakeMinDelegation = (await connection.getStakeMinimumDelegation()).value;
  const stakeAccountRent = await connection.getMinimumBalanceForRentExemption(StakeProgram.space);
  const required = stakeAccountRent + Math.max(stakeMinDelegation, MINIMUM_ACTIVE_STAKE);

  // the pool's lamports per pool token, rounded up, is the tolerance SPL adds to the withdrawable minimum
  const totalLamports = BigInt(stakePool.totalLamports.toString());
  const poolTokenSupply = BigInt(stakePool.poolTokenSupply.toString());
  const lamportsPerPoolToken = Number((totalLamports + poolTokenSupply - 1n) / poolTokenSupply);

  return { required, withdrawable: required + stakeMinDelegation + lamportsPerPoolToken };
}

// Run the main function
main().catch((error) => {
  console.error("Unexpected error:", error);
  process.exit(1);
});
