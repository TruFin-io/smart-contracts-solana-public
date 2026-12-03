/**
 * One `TestContext` per test: a fresh LiteSVM with the Staker program loaded and, on request,
 * the staker initialized, a stake pool whose staker authority is the program, and one validator
 * in it. Everything a test needs is reachable from the context, and nothing is shared between
 * tests, so each `it` sets up exactly the state it asserts on.
 *
 *   let ctx: TestContext;
 *   beforeEach(async () => { ctx = await TestContext.create({ validator: true }); });
 */
import { BN, Program, Wallet } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  StakeProgram,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { createAssociatedTokenAccountInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Staker } from "../../target/types/staker";
import { CreateStakePoolResponse, StakePool, StakePoolAccounts, ValidatorList, ValidatorStakeInfo } from "../stake_pool/types";
import {
  CreateStakePoolOptions,
  StakePoolFees,
  buildSetStakerIx,
  createStakePool,
  decodeValidatorListAccount,
  findEphemeralStakeAccount,
  findTransientStakeAccount,
  findValidatorStakeAccount,
  findValidatorStakeInfo,
  getStakePool,
  getStakePoolSharePrice,
  initStaker,
  randomStakeSeed,
  recordedTransientStakeSeed,
  recordedValidatorSeed,
  transientStakeSeedFor,
  updatePoolStakeBalance,
  updateValidatorListBalance,
} from "../helpers";
import { createTestProvider, stakerProgram } from "./bootstrap";
import { LiteSVMConnection, LiteSVMProvider } from "./provider";

export type PoolOptions = CreateStakePoolOptions & {
  fees?: StakePoolFees;
  /** Hand the pool's staker authority to the program's staker PDA (default true). */
  programIsStaker?: boolean;
};

export type ContextOptions = {
  /** Initialize the Staker program: the wallet is the owner, `ctx.stakeManager` the stake manager (default true). */
  staker?: boolean;
  /** Create a stake pool (default false). */
  pool?: boolean | PoolOptions;
  /** Add the context's vote account to the pool through the program, with this validator seed (default 0). Implies `pool`. */
  validator?: boolean | number;
};

/** Seeds for the validator-specific instructions; what is not given is picked the way clients do. */
export type StakeSeeds = { transientSeed?: number | BN; ephemeralSeed?: number | BN };

export class TestContext {
  readonly client: LiteSVMConnection;
  readonly connection: Connection;
  readonly program: Program<Staker>;
  /** The suite wallet: pays for everything, owns the staker, and is therefore an agent. */
  readonly owner: Wallet;
  /** The staker's stake manager, funded. */
  readonly stakeManager: Keypair;
  /** The pool manager, funded. */
  readonly manager: Keypair;
  /** The pool's initial staker authority keypair, funded; replaced by the program's PDA unless `programIsStaker` is false. */
  readonly poolStaker: Keypair;
  /** The validator vote account the VM was created with. */
  readonly voteAccount: PublicKey;
  /** Rent-exempt minimum of a stake account. */
  readonly stakeRent: number;
  readonly accessPda: PublicKey;
  readonly stakerAuthorityPda: PublicKey;

  poolInfo?: CreateStakePoolResponse;
  /** The seed the validator was added with (see `addValidator`). */
  validatorSeed = 0;

  private constructor(readonly provider: LiteSVMProvider) {
    this.client = provider.client;
    this.connection = provider.connection;
    this.program = stakerProgram(provider);
    this.owner = provider.wallet;
    this.stakeManager = this.createUser();
    this.manager = this.createUser();
    this.poolStaker = this.createUser();
    this.voteAccount = this.client.validators[0];
    this.stakeRent = Number(provider.svm.minimumBalanceForRentExemption(BigInt(StakeProgram.space)));
    [this.accessPda] = PublicKey.findProgramAddressSync([Buffer.from("access")], this.program.programId);
    [this.stakerAuthorityPda] = PublicKey.findProgramAddressSync([Buffer.from("staker")], this.program.programId);
  }

  static async create(options: ContextOptions = {}): Promise<TestContext> {
    const ctx = new TestContext(createTestProvider());
    const wantsValidator = options.validator !== undefined && options.validator !== false;
    const wantsPool = wantsValidator || (options.pool !== undefined && options.pool !== false);
    if (options.staker !== false) await ctx.initializeStaker();
    if (wantsPool) await ctx.createPool(typeof options.pool === "object" ? options.pool : {});
    if (wantsValidator) await ctx.addValidator(typeof options.validator === "number" ? options.validator : 0);
    return ctx;
  }

  // --------------------------------------------------------------------------------------------
  // Setup
  // --------------------------------------------------------------------------------------------

  async initializeStaker(): Promise<void> {
    await initStaker(this.provider, this.owner.publicKey, this.stakeManager.publicKey);
  }

  async createPool(options: PoolOptions = {}): Promise<CreateStakePoolResponse> {
    this.poolInfo = await createStakePool(
      this.provider,
      this.program.programId,
      this.manager,
      this.poolStaker,
      options.fees,
      options
    );
    if (options.programIsStaker !== false) await this.setPoolStaker(this.stakerAuthorityPda);
    return this.poolInfo;
  }

  /** The manager hands the pool's staker authority to `newStaker`. */
  async setPoolStaker(newStaker: PublicKey): Promise<void> {
    await this.send([buildSetStakerIx(this.pool.stakePoolAccount, this.manager.publicKey, newStaker)], [this.manager]);
  }

  /** The pool's accounts; throws when the context was created without one. */
  get pool(): StakePoolAccounts {
    if (!this.poolInfo) throw new Error("this TestContext has no stake pool: create it with { pool: true }");
    return this.poolInfo.accounts;
  }

  // --------------------------------------------------------------------------------------------
  // Accounts
  // --------------------------------------------------------------------------------------------

  /** A fresh keypair holding `sol` SOL. */
  createUser(sol: number = 100): Keypair {
    const user = Keypair.generate();
    this.fund(user.publicKey, sol);
    return user;
  }

  fund(to: PublicKey, sol: number): void {
    this.client.fund(to, BigInt(Math.round(sol * LAMPORTS_PER_SOL)));
  }

  /** The pool token ATA of `owner`, created (paid by `payer`) if it does not exist yet. */
  async createPoolTokenAccount(owner: PublicKey, payer: Keypair = this.owner.payer): Promise<PublicKey> {
    const ata = getAssociatedTokenAddressSync(this.pool.poolMintAccount, owner);
    if (!(await this.connection.getAccountInfo(ata))) {
      await this.send([createAssociatedTokenAccountInstruction(payer.publicKey, ata, owner, this.pool.poolMintAccount)], [payer]);
    }
    return ata;
  }

  /** An uninitialized stake account holding its rent, paid by `payer`, for withdrawals to split into. */
  async createStakeAccount(payer: Keypair): Promise<PublicKey> {
    const account = Keypair.generate();
    await this.send(
      [
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: account.publicKey,
          lamports: this.stakeRent,
          space: StakeProgram.space,
          programId: StakeProgram.programId,
        }),
      ],
      [payer, account]
    );
    return account.publicKey;
  }

  async send(instructions: TransactionInstruction[], signers: Keypair[] = []): Promise<string> {
    return this.provider.sendAndConfirm(new Transaction().add(...instructions), signers);
  }

  async balance(account: PublicKey): Promise<number> {
    return this.connection.getBalance(account);
  }

  async tokenBalance(tokenAccount: PublicKey): Promise<number> {
    return Number((await this.connection.getTokenAccountBalance(tokenAccount)).value.amount);
  }

  // --------------------------------------------------------------------------------------------
  // Staker instructions, signed by the owner (an agent)
  // --------------------------------------------------------------------------------------------

  addAgent(agent: PublicKey): Promise<string> {
    return this.program.methods.addAgent(agent).rpc();
  }
  removeAgent(agent: PublicKey): Promise<string> {
    return this.program.methods.removeAgent(agent).rpc();
  }
  whitelist(user: PublicKey): Promise<string> {
    return this.program.methods.addUserToWhitelist(user).rpc();
  }
  blacklist(user: PublicKey): Promise<string> {
    return this.program.methods.addUserToBlacklist(user).rpc();
  }
  clearStatus(user: PublicKey): Promise<string> {
    return this.program.methods.clearUserStatus(user).rpc();
  }
  pause(): Promise<string> {
    return this.program.methods.pause().accountsPartial({ owner: this.owner.publicKey }).rpc();
  }
  unpause(): Promise<string> {
    return this.program.methods.unpause().accountsPartial({ owner: this.owner.publicKey }).rpc();
  }

  // --------------------------------------------------------------------------------------------
  // Validators
  // --------------------------------------------------------------------------------------------

  /** Adds the context's validator through the program with `seed`, funded by `signer` (the owner). */
  async addValidator(seed: number = 0, signer: Keypair = this.owner.payer): Promise<string> {
    const signature = await this.program.methods
      .addValidator(seed)
      .accounts(this.addValidatorAccounts(seed))
      .signers([signer])
      .rpc();
    this.validatorSeed = seed;
    return signature;
  }

  addValidatorAccounts(seed: number = this.validatorSeed) {
    return {
      stakePool: this.pool.stakePoolAccount,
      reserveStake: this.pool.reserveStakeAccount,
      withdrawAuthority: this.pool.withdrawAuthorityAccount,
      validatorList: this.pool.validatorListAccount,
      validatorStakeAccount: findValidatorStakeAccount(this.voteAccount, this.pool.stakePoolAccount, seed),
      validatorVoteAccount: this.voteAccount,
    };
  }

  /** Removes the context's validator through the program, naming the transient the list records. */
  async removeValidator(transientSeed?: number | BN): Promise<string> {
    return this.program.methods
      .removeValidator()
      .accounts(await this.removeValidatorAccounts(transientSeed))
      .rpc();
  }

  async removeValidatorAccounts(transientSeed?: number | BN) {
    const seed = transientSeed ?? recordedTransientStakeSeed(await this.validatorInfo());
    return {
      stakePool: this.pool.stakePoolAccount,
      withdrawAuthority: this.pool.withdrawAuthorityAccount,
      validatorList: this.pool.validatorListAccount,
      validatorStakeAccount: this.validatorStakeAccount,
      transientStakeAccount: this.transientAt(seed),
    };
  }

  /** The validator stake account of the context's validator (seed `validatorSeed`). */
  get validatorStakeAccount(): PublicKey {
    return findValidatorStakeAccount(this.voteAccount, this.pool.stakePoolAccount, this.validatorSeed);
  }

  transientAt(seed: number | BN): PublicKey {
    return findTransientStakeAccount(this.voteAccount, this.pool.stakePoolAccount, seed);
  }

  ephemeralAt(seed: number | BN): PublicKey {
    return findEphemeralStakeAccount(this.pool.stakePoolAccount, seed);
  }

  // --------------------------------------------------------------------------------------------
  // Deposits and stake management through the program
  // --------------------------------------------------------------------------------------------

  depositAccounts(user: PublicKey, userPoolTokenAccount: PublicKey) {
    return {
      user,
      stakePool: this.pool.stakePoolAccount,
      depositAuthority: this.pool.depositAuthorityAccount,
      withdrawAuthority: this.pool.withdrawAuthorityAccount,
      poolReserve: this.pool.reserveStakeAccount,
      userPoolTokenAccount,
      feeTokenAccount: this.pool.feesTokenAccount,
      poolMint: this.pool.poolMintAccount,
      referralFeeTokenAccount: this.pool.feesTokenAccount,
      validatorList: this.pool.validatorListAccount,
    };
  }

  /** `user` deposits `lamports` through the program into their pool token account (created if needed). */
  async deposit(user: Keypair, lamports: number | BN, userPoolTokenAccount?: PublicKey): Promise<string> {
    const ata = userPoolTokenAccount ?? (await this.createPoolTokenAccount(user.publicKey, user));
    return this.program.methods
      .deposit(new BN(lamports))
      .accounts(this.depositAccounts(user.publicKey, ata))
      .signers([user])
      .rpc();
  }

  /** Resolves seeds the way clients do: the recorded transient seed while one is in flight, fresh random seeds otherwise. */
  async resolveSeeds(seeds: StakeSeeds = {}): Promise<{ transientSeed: BN; ephemeralSeed: BN }> {
    const transientSeed =
      seeds.transientSeed !== undefined ? new BN(seeds.transientSeed) : transientStakeSeedFor(await this.validatorInfo());
    const ephemeralSeed = seeds.ephemeralSeed !== undefined ? new BN(seeds.ephemeralSeed) : randomStakeSeed();
    return { transientSeed, ephemeralSeed };
  }

  rebalanceAccounts(transientSeed: number | BN, ephemeralSeed: number | BN, signer: PublicKey = this.stakeManager.publicKey) {
    return {
      signer,
      validatorVoteAccount: this.voteAccount,
      stakePool: this.pool.stakePoolAccount,
      reserveStake: this.pool.reserveStakeAccount,
      withdrawAuthority: this.pool.withdrawAuthorityAccount,
      validatorList: this.pool.validatorListAccount,
      validatorStakeAccount: this.validatorStakeAccount,
      transientStakeAccount: this.transientAt(transientSeed),
      ephemeralStakeAccount: this.ephemeralAt(ephemeralSeed),
    };
  }

  async increaseStake(lamports: number | BN, seeds: StakeSeeds = {}, signer: Keypair = this.stakeManager): Promise<string> {
    const { transientSeed, ephemeralSeed } = await this.resolveSeeds(seeds);
    return this.program.methods
      .increaseValidatorStake(new BN(lamports), transientSeed, ephemeralSeed)
      .accounts(this.rebalanceAccounts(transientSeed, ephemeralSeed, signer.publicKey))
      .signers([signer])
      .rpc();
  }

  async decreaseStake(lamports: number | BN, seeds: StakeSeeds = {}, signer: Keypair = this.stakeManager): Promise<string> {
    const { transientSeed, ephemeralSeed } = await this.resolveSeeds(seeds);
    return this.program.methods
      .decreaseValidatorStake(new BN(lamports), transientSeed, ephemeralSeed)
      .accounts(this.rebalanceAccounts(transientSeed, ephemeralSeed, signer.publicKey))
      .signers([signer])
      .rpc();
  }

  depositToValidatorAccounts(user: PublicKey, userPoolTokenAccount: PublicKey, transientSeed: number | BN, ephemeralSeed: number | BN) {
    return {
      ...this.depositAccounts(user, userPoolTokenAccount),
      ephemeralStakeAccount: this.ephemeralAt(ephemeralSeed),
      transientStakeAccount: this.transientAt(transientSeed),
      validatorStakeAccount: this.validatorStakeAccount,
      validatorVoteAccount: this.voteAccount,
    };
  }

  async depositToValidator(user: Keypair, lamports: number | BN, seeds: StakeSeeds = {}, userPoolTokenAccount?: PublicKey): Promise<string> {
    const ata = userPoolTokenAccount ?? (await this.createPoolTokenAccount(user.publicKey, user));
    const { transientSeed, ephemeralSeed } = await this.resolveSeeds(seeds);
    return this.program.methods
      .depositToSpecificValidator(new BN(lamports), transientSeed, ephemeralSeed)
      .accounts(this.depositToValidatorAccounts(user.publicKey, ata, transientSeed, ephemeralSeed))
      .signers([user])
      .rpc();
  }

  // --------------------------------------------------------------------------------------------
  // Pool state and epochs
  // --------------------------------------------------------------------------------------------

  stakePool(): Promise<StakePool> {
    return getStakePool(this.connection, this.pool.stakePoolAccount);
  }

  validatorList(): Promise<ValidatorList> {
    return decodeValidatorListAccount(this.connection, this.pool.validatorListAccount);
  }

  /** The validator list entry of the context's validator; throws when it is not in the pool. */
  async validatorInfo(): Promise<ValidatorStakeInfo> {
    return findValidatorStakeInfo(await this.validatorList(), this.voteAccount);
  }

  sharePrice(): Promise<number> {
    return getStakePoolSharePrice(this.connection, this.pool.stakePoolAccount);
  }

  /**
   * The permissionless maintenance a bot runs each epoch: UpdateValidatorListBalance for the
   * context's validator (when it is in the list) and UpdateStakePoolBalance.
   */
  async updatePool(): Promise<void> {
    const list = await this.validatorList();
    const info = list.validators.find((v: ValidatorStakeInfo) => v.vote_account_address.equals(this.voteAccount));
    if (info) {
      await updateValidatorListBalance(
        this.provider,
        this.voteAccount,
        this.pool.stakePoolAccount,
        this.pool.withdrawAuthorityAccount,
        this.pool.validatorListAccount,
        this.pool.reserveStakeAccount,
        recordedTransientStakeSeed(info),
        recordedValidatorSeed(info)
      );
    }
    await updatePoolStakeBalance(
      this.provider,
      this.pool.stakePoolAccount,
      this.pool.withdrawAuthorityAccount,
      this.pool.validatorListAccount,
      this.pool.reserveStakeAccount,
      this.pool.poolMintAccount,
      this.pool.feesTokenAccount
    );
  }

  /** Advances the clock; each boundary pays staking rewards (see `LiteSVMConnection.moveEpochForward`). */
  moveEpochForward(epochs: number = 1, rewardBps?: number): void {
    this.client.moveEpochForward(epochs, rewardBps);
  }

  async moveEpochForwardAndUpdatePool(epochs: number = 1): Promise<void> {
    this.moveEpochForward(epochs);
    await this.updatePool();
  }

  epoch(): number {
    return Number(this.provider.svm.getClock().epoch);
  }
}
