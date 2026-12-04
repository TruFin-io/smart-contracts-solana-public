/**
 * Anchor `Provider` and web3.js `Connection` stand-ins backed by LiteSVM.
 *
 * LiteSVM runs the Solana runtime in-process: no validator, no RPC, no websocket. Everything is
 * synchronous and sub-millisecond, and time only moves when a test asks it to. The classes below
 * give the existing test suite (Anchor 0.30 client, web3.js 1.x, spl-token helpers) the small
 * RPC surface it actually uses, so tests keep calling `provider.sendAndConfirm`,
 * `connection.getBalance`, `getAccount(connection, ...)` and friends unchanged.
 *
 * litesvm >= 1.0 is typed against `@solana/kit`, so transactions and addresses are bridged at
 * the boundary: web3.js transactions are serialized and decoded into kit transactions, and
 * `PublicKey`s become kit `Address`es.
 */
import * as anchor from "@coral-xyz/anchor";
import { Wallet } from "@coral-xyz/anchor";
import {
  AccountInfo,
  Commitment,
  ConfirmOptions,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SendOptions,
  SendTransactionError,
  Signer,
  StakeProgram,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  VersionedTransaction,
  VoteInit,
  VoteProgram,
} from "@solana/web3.js";
import { AccountLayout, MintLayout } from "@solana/spl-token";
import { address, getTransactionDecoder, lamports as kitLamports } from "@solana/kit";
import type { Address } from "@solana/kit";
import { Clock, FailedTransactionMetadata, LiteSVM, SimulatedTransactionInfo, TransactionMetadata } from "litesvm";

const bs58 = anchor.utils.bytes.bs58;

/** Mainnet epoch length; LiteSVM has no slot progression, so this only shapes `getEpochInfo`. */
export const SLOTS_PER_EPOCH = 432000n;

/**
 * Per-epoch staking reward paid by `moveEpochForward` to every effective delegation, in basis
 * points of the delegated stake (1 bp = 0.01%). The old local validator paid a few lamports per SOL
 * per short epoch; this is deliberately larger so accounting errors are visible, while small
 * enough that balance assertions written against the validator still hold.
 */
export const DEFAULT_EPOCH_REWARD_BPS = 1;

// StakeStateV2::Stake wire layout (bincode, 200 bytes):
//   u32 tag (2 = Stake) | Meta { rent_exempt_reserve u64, authorized 64, lockup 48 } |
//   Delegation { voter 32, stake u64, activation_epoch u64, deactivation_epoch u64, rate f64 } | ...
const STAKE_STATE_TAG_STAKE = 2;
const DELEGATION_STAKE_OFFSET = 156;
const DELEGATION_ACTIVATION_OFFSET = 164;
const DELEGATION_DEACTIVATION_OFFSET = 172;
const STAKE_STATE_SIZE = 200;

/** Stake program `GetMinimumDelegation` instruction (bincode u32 discriminant 13). */
const GET_MINIMUM_DELEGATION_IX = 13;

// Names for litesvm's numeric (fieldless) error variants, indexed by ordinal. They mirror the
// `InstructionErrorFieldless` and `TransactionErrorFieldless` const enums in litesvm's
// dist/internal.d.ts for the exact version pinned in package.json: recheck both tables when
// upgrading litesvm.
const INSTRUCTION_ERROR_NAMES = [
  "GenericError", "InvalidArgument", "InvalidInstructionData", "InvalidAccountData", "AccountDataTooSmall",
  "InsufficientFunds", "IncorrectProgramId", "MissingRequiredSignature", "AccountAlreadyInitialized",
  "UninitializedAccount", "UnbalancedInstruction", "ModifiedProgramId", "ExternalAccountLamportSpend",
  "ExternalAccountDataModified", "ReadonlyLamportChange", "ReadonlyDataModified", "DuplicateAccountIndex",
  "ExecutableModified", "RentEpochModified", "NotEnoughAccountKeys", "AccountDataSizeChanged",
  "AccountNotExecutable", "AccountBorrowFailed", "AccountBorrowOutstanding", "DuplicateAccountOutOfSync",
  "InvalidError", "ExecutableDataModified", "ExecutableLamportChange", "ExecutableAccountNotRentExempt",
  "UnsupportedProgramId", "CallDepth", "MissingAccount", "ReentrancyNotAllowed", "MaxSeedLengthExceeded",
  "InvalidSeeds", "InvalidRealloc", "ComputationalBudgetExceeded", "PrivilegeEscalation",
  "ProgramEnvironmentSetupFailure", "ProgramFailedToComplete", "ProgramFailedToCompile", "Immutable",
  "IncorrectAuthority", "AccountNotRentExempt", "InvalidAccountOwner", "ArithmeticOverflow",
  "UnsupportedSysvar", "IllegalOwner", "MaxAccountsDataAllocationsExceeded", "MaxAccountsExceeded",
  "MaxInstructionTraceLengthExceeded", "BuiltinProgramsMustConsumeComputeUnits", "BorshIoError",
];

const TRANSACTION_ERROR_NAMES = [
  "AccountInUse", "AccountLoadedTwice", "AccountNotFound", "ProgramAccountNotFound", "InsufficientFundsForFee",
  "InvalidAccountForFee", "AlreadyProcessed", "BlockhashNotFound", "CallChainTooDeep", "MissingSignatureForFee",
  "InvalidAccountIndex", "SignatureFailure", "InvalidProgramForExecution", "SanitizeFailure", "ClusterMaintenance",
  "AccountBorrowOutstanding", "WouldExceedMaxBlockCostLimit", "UnsupportedVersion", "InvalidWritableAccount",
  "WouldExceedMaxAccountCostLimit", "WouldExceedAccountDataBlockLimit", "TooManyAccountLocks",
  "AddressLookupTableNotFound", "InvalidAddressLookupTableOwner", "InvalidAddressLookupTableData",
  "InvalidAddressLookupTableIndex", "InvalidRentPayingAccount", "WouldExceedMaxVoteCostLimit",
  "WouldExceedAccountDataTotalLimit", "MaxLoadedAccountsDataSizeExceeded", "ResanitizationNeeded",
  "InvalidLoadedAccountsDataSizeLimit", "UnbalancedTransaction", "ProgramCacheHitMaxLimit", "CommitCancelled",
];

export const toAddress = (pk: PublicKey): Address => address(pk.toBase58());

const txDecoder = getTransactionDecoder();

/** Decodes a serialized web3.js transaction into the kit transaction LiteSVM expects. */
export function toKitTransaction(wire: Uint8Array) {
  return txDecoder.decode(wire);
}

/**
 * Renders a LiteSVM transaction error the way the RPC does in `SendTransactionError.transactionMessage`,
 * e.g. "Error processing Instruction 0: custom program error: 0x0", so existing assertions and
 * Anchor's error translation keep working.
 */
export function describeTransactionError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { index?: number; err?: () => unknown; accountIndex?: number };
    if (typeof e.index === "number" && typeof e.err === "function") {
      const ie = e.err() as { code?: number; msg?: string } | number;
      if (typeof ie === "number") {
        return `Error processing Instruction ${e.index}: ${INSTRUCTION_ERROR_NAMES[ie] ?? `InstructionError(${ie})`}`;
      }
      if (ie && typeof ie.code === "number") {
        return `Error processing Instruction ${e.index}: custom program error: 0x${ie.code.toString(16)}`;
      }
      if (ie && typeof ie.msg === "string") {
        return `Error processing Instruction ${e.index}: ${ie.msg}`;
      }
      return `Error processing Instruction ${e.index}: ${String(ie)}`;
    }
    if (typeof e.index === "number") return `DuplicateInstruction(${e.index})`;
    if (typeof e.accountIndex === "number") return `${String(err)}`;
  }
  if (typeof err === "number") return TRANSACTION_ERROR_NAMES[err] ?? `TransactionError(${err})`;
  return String(err);
}

function rpcStyleMessage(err: unknown): string {
  return `Transaction simulation failed: ${describeTransactionError(err)}`;
}

/** Signature of a serialized transaction: the first 64 bytes after the compact-u16 signature count. */
function wireSignature(wire: Uint8Array): string {
  return bs58.encode(Buffer.from(wire.subarray(1, 65)));
}

/** Thrown by `LiteSVMProvider.simulate`, shaped like Anchor's `SimulateError`. */
export class LiteSVMSimulateError extends Error {
  constructor(
    readonly simulationResponse: { err: string; logs: string[]; unitsConsumed: number },
    message?: string
  ) {
    super(message ?? simulationResponse.err);
    this.name = "SimulateError";
  }
  get logs(): string[] {
    return this.simulationResponse.logs;
  }
}

/**
 * The subset of `Connection` the suite uses, answered from the in-process VM. Methods are async
 * only to match web3.js signatures; nothing here waits on anything.
 */
export class LiteSVMConnection {
  readonly commitment: Commitment = "confirmed";
  readonly rpcEndpoint = "litesvm://in-process";

  /** Transactions this connection processed, for `getTransaction`. */
  private readonly transactions = new Map<string, TransactionMetadata>();
  /** Signatures handed out by `requestAirdrop`, so they can be confirmed like processed ones. */
  private readonly airdrops = new Set<string>();
  /** Vote accounts created through `createVoteAccount`, reported by `getVoteAccounts`. */
  private readonly voteAccounts: { vote: PublicKey; node: PublicKey }[] = [];
  /** Slot at which the current epoch started, for `getEpochInfo().slotIndex`. */
  private epochStartSlot: bigint;

  constructor(
    readonly svm: LiteSVM,
    /** Pays for the internal transactions this shim sends (vote account creation, simulations). */
    readonly payer: Keypair
  ) {
    this.epochStartSlot = svm.getClock().slot;
  }

  // --------------------------------------------------------------------------------------------
  // Test-only controls: things a validator did for us, and things it could not do at all
  // --------------------------------------------------------------------------------------------

  /**
   * Credits `amount` lamports to `to`, creating a system account if needed. Unlike `svm.airdrop`
   * this does not draw on LiteSVM's faucet, so tests can fund as much as they like.
   */
  fund(to: PublicKey, amount: bigint): void {
    const existing = this.svm.getAccount(toAddress(to));
    if (existing.exists) {
      this.svm.setAccount({ ...existing, lamports: kitLamports(existing.lamports + amount) });
    } else {
      this.svm.setAccount({
        address: toAddress(to),
        data: new Uint8Array(0),
        executable: false,
        lamports: kitLamports(amount),
        programAddress: toAddress(SystemProgram.programId),
        space: 0n,
      });
    }
  }

  /** The vote accounts created through `createVoteAccount`, in creation order. */
  get validators(): PublicKey[] {
    return this.voteAccounts.map((v) => v.vote);
  }

  /** Creates and initializes a vote account, the validator the stake pool tests delegate to. */
  createVoteAccount(): PublicKey {
    const vote = Keypair.generate();
    const node = Keypair.generate();
    this.fund(node.publicKey, BigInt(LAMPORTS_PER_SOL));
    const tx = VoteProgram.createAccount({
      fromPubkey: this.payer.publicKey,
      votePubkey: vote.publicKey,
      voteInit: new VoteInit(node.publicKey, node.publicKey, node.publicKey, 0),
      lamports: Number(this.svm.minimumBalanceForRentExemption(BigInt(VoteProgram.space))),
    });
    tx.feePayer = this.payer.publicKey;
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.sign(this.payer, vote, node);
    this.processWire(tx.serialize());
    this.voteAccounts.push({ vote: vote.publicKey, node: node.publicKey });
    return vote.publicKey;
  }

  /**
   * Advances the clock by `epochs` epochs. Before each boundary the stakes that were effective
   * during the ending epoch are paid `rewardBps` of their delegation, mirroring what the runtime
   * does at a real epoch boundary (the validator-based suite relied on those rewards accruing).
   *
   * LiteSVM runs no epoch-boundary processing itself and `warpToSlot` changes only the slot, so
   * the Clock sysvar is written directly. With an empty StakeHistory a delegation is fully active
   * one epoch after it was made, which is also when it starts earning here.
   */
  moveEpochForward(epochs: number = 1, rewardBps: number = DEFAULT_EPOCH_REWARD_BPS): void {
    for (let i = 0; i < epochs; i++) {
      const clock = this.svm.getClock();
      if (rewardBps > 0) this.payStakingRewards(clock.epoch, rewardBps);
      const nextEpoch = clock.epoch + 1n;
      const nextSlot = clock.slot + SLOTS_PER_EPOCH;
      const epochSeconds = SLOTS_PER_EPOCH * 400n / 1000n;
      this.svm.setClock(
        new Clock(
          nextSlot,
          clock.epochStartTimestamp + epochSeconds,
          nextEpoch,
          nextEpoch + 1n,
          clock.unixTimestamp + epochSeconds
        )
      );
      this.epochStartSlot = nextSlot;
    }
  }

  /**
   * Pays staking rewards for `endingEpoch` to every delegated stake account that was effective
   * during it (activated before it, not yet deactivated). A reward is what the runtime does at
   * the boundary: lamports are credited to the account AND `delegation.stake` grows by the same
   * amount. Crediting lamports alone is not a reward: SPL's UpdateValidatorListBalance treats
   * lamports above the delegation as excess and sweeps them into the reserve.
   */
  payStakingRewards(endingEpoch: bigint, rewardBps: number): void {
    for (const account of this.svm.getProgramAccounts(toAddress(StakeProgram.programId))) {
      const data = Buffer.from(account.data as Uint8Array);
      if (data.length !== STAKE_STATE_SIZE || data.readUInt32LE(0) !== STAKE_STATE_TAG_STAKE) continue;
      const activationEpoch = data.readBigUInt64LE(DELEGATION_ACTIVATION_OFFSET);
      const deactivationEpoch = data.readBigUInt64LE(DELEGATION_DEACTIVATION_OFFSET);
      if (activationEpoch >= endingEpoch || deactivationEpoch < endingEpoch) continue;
      const stake = data.readBigUInt64LE(DELEGATION_STAKE_OFFSET);
      const reward = (stake * BigInt(rewardBps)) / 10000n;
      if (reward === 0n) continue;
      this.creditStakeReward(new PublicKey(account.address), reward);
    }
  }

  /** Credits a staking reward to one delegated stake account: lamports and `delegation.stake`. */
  creditStakeReward(stakeAccount: PublicKey, reward: bigint): void {
    const account = this.svm.getAccount(toAddress(stakeAccount));
    if (!account.exists) throw new Error(`stake account ${stakeAccount.toBase58()} does not exist`);
    const data = Buffer.from(account.data as Uint8Array);
    if (data.readUInt32LE(0) !== STAKE_STATE_TAG_STAKE) {
      throw new Error(`${stakeAccount.toBase58()} is not a delegated stake account`);
    }
    data.writeBigUInt64LE(data.readBigUInt64LE(DELEGATION_STAKE_OFFSET) + reward, DELEGATION_STAKE_OFFSET);
    this.svm.setAccount({ ...account, data: new Uint8Array(data), lamports: kitLamports(account.lamports + reward) });
  }

  /**
   * Deactivates a delegated stake account in the current epoch, writing `delegation.deactivation_epoch`
   * the way the permissionless `DeactivateDelinquent` does. That instruction cannot run here: it needs
   * a reference vote account that voted in each of the last 5 epochs, and the test vote accounts never vote.
   */
  deactivateStake(stakeAccount: PublicKey): void {
    const account = this.svm.getAccount(toAddress(stakeAccount));
    if (!account.exists) throw new Error(`stake account ${stakeAccount.toBase58()} does not exist`);
    const data = Buffer.from(account.data as Uint8Array);
    if (data.readUInt32LE(0) !== STAKE_STATE_TAG_STAKE) {
      throw new Error(`${stakeAccount.toBase58()} is not a delegated stake account`);
    }
    data.writeBigUInt64LE(this.svm.getClock().epoch, DELEGATION_DEACTIVATION_OFFSET);
    this.svm.setAccount({ ...account, data: new Uint8Array(data) });
  }

  // --------------------------------------------------------------------------------------------
  // Transaction processing
  // --------------------------------------------------------------------------------------------

  /** Executes a serialized transaction; throws `SendTransactionError` (with logs) on failure. */
  processWire(wire: Uint8Array): string {
    const signature = wireSignature(wire);
    const result = this.svm.sendTransaction(toKitTransaction(wire));
    // A fresh blockhash per transaction: re-sending an identical instruction set gets a new
    // signature instead of LiteSVM's AlreadyProcessed (sigverify + history are on by default).
    // Only the latest blockhash is valid afterwards: a transaction still carrying an older one
    // fails with BlockhashNotFound, which is why `sendTransaction` and `LiteSVMProvider` restamp
    // the blockhash whenever they sign.
    this.svm.expireBlockhash();
    if (result instanceof FailedTransactionMetadata) {
      throw new SendTransactionError({
        action: "send",
        signature,
        transactionMessage: rpcStyleMessage(result.err()),
        logs: result.meta().logs(),
      });
    }
    this.transactions.set(signature, result);
    return signature;
  }

  /**
   * Simulates a transaction without signature verification, like the RPC's default
   * `sigVerify: false`, so unsigned or partially signed transactions still reach the program.
   */
  simulateWire(wire: Uint8Array): { err: string | null; logs: string[]; unitsConsumed: number; returnData: { programId: string; data: [string, "base64"] } | null } {
    this.svm.withSigverify(false);
    let result: FailedTransactionMetadata | SimulatedTransactionInfo;
    try {
      result = this.svm.simulateTransaction(toKitTransaction(wire));
    } finally {
      this.svm.withSigverify(true);
    }
    if (result instanceof FailedTransactionMetadata) {
      return {
        err: describeTransactionError(result.err()),
        logs: result.meta().logs(),
        unitsConsumed: Number(result.meta().computeUnitsConsumed()),
        returnData: null,
      };
    }
    const meta = result.meta();
    const returnData = meta.returnData();
    const programId = new PublicKey(returnData.programId()).toBase58();
    const data = Buffer.from(returnData.data());
    return {
      err: null,
      logs: meta.logs(),
      unitsConsumed: Number(meta.computeUnitsConsumed()),
      returnData: data.length > 0 ? { programId, data: [data.toString("base64"), "base64"] } : null,
    };
  }

  // --------------------------------------------------------------------------------------------
  // web3.js Connection surface
  // --------------------------------------------------------------------------------------------

  async getAccountInfo(publicKey: PublicKey, _commitment?: unknown): Promise<AccountInfo<Buffer> | null> {
    return this.accountInfo(publicKey);
  }

  async getAccountInfoAndContext(publicKey: PublicKey, _commitment?: unknown) {
    return { context: this.context(), value: this.accountInfo(publicKey) };
  }

  async getMultipleAccountsInfo(publicKeys: PublicKey[], _commitment?: unknown): Promise<(AccountInfo<Buffer> | null)[]> {
    return publicKeys.map((pk) => this.accountInfo(pk));
  }

  /** JSON-parsed account data is not available in-process; read the raw account with `getAccountInfo`. */
  async getParsedAccountInfo(_publicKey: PublicKey, _commitment?: unknown): Promise<never> {
    throw new Error(
      "getParsedAccountInfo is not supported by LiteSVMConnection; use getAccountInfo and decode the data"
    );
  }

  async getBalance(publicKey: PublicKey, _commitment?: unknown): Promise<number> {
    return Number(this.svm.getBalance(toAddress(publicKey)) ?? 0n);
  }

  async getMinimumBalanceForRentExemption(dataLength: number, _commitment?: unknown): Promise<number> {
    return Number(this.svm.minimumBalanceForRentExemption(BigInt(dataLength)));
  }

  async getLatestBlockhash(_commitment?: unknown) {
    return { blockhash: this.svm.latestBlockhash(), lastValidBlockHeight: Number(this.svm.getClock().slot) + 150 };
  }

  async getSlot(_commitment?: unknown): Promise<number> {
    return Number(this.svm.getClock().slot);
  }

  async getEpochInfo(_commitment?: unknown) {
    const clock = this.svm.getClock();
    return {
      epoch: Number(clock.epoch),
      slotIndex: Number(clock.slot - this.epochStartSlot),
      slotsInEpoch: Number(SLOTS_PER_EPOCH),
      absoluteSlot: Number(clock.slot),
      blockHeight: Number(clock.slot),
      transactionCount: this.transactions.size,
    };
  }

  async getTokenAccountBalance(publicKey: PublicKey, _commitment?: unknown) {
    const account = this.accountInfo(publicKey);
    if (!account) throw new Error(`could not find account ${publicKey.toBase58()}`);
    const token = AccountLayout.decode(account.data);
    const mint = this.accountInfo(new PublicKey(token.mint));
    const decimals = mint ? MintLayout.decode(mint.data).decimals : 0;
    const amount = token.amount.toString();
    const uiAmount = Number(token.amount) / 10 ** decimals;
    return { context: this.context(), value: { amount, decimals, uiAmount, uiAmountString: uiAmount.toString() } };
  }

  async getVoteAccounts(_commitment?: unknown) {
    const current = this.voteAccounts.map(({ vote, node }) => ({
      votePubkey: vote.toBase58(),
      nodePubkey: node.toBase58(),
      activatedStake: 0,
      epochVoteAccount: true,
      epochCredits: [] as [number, number, number][],
      commission: 0,
      lastVote: Number(this.svm.getClock().slot),
      rootSlot: Number(this.svm.getClock().slot),
    }));
    return { current, delinquent: [] as typeof current };
  }

  /** Asks the stake program itself, through its GetMinimumDelegation instruction. */
  async getStakeMinimumDelegation(_config?: unknown) {
    const tx = new Transaction().add(
      new TransactionInstruction({
        programId: StakeProgram.programId,
        keys: [],
        data: Buffer.from(new Uint32Array([GET_MINIMUM_DELEGATION_IX]).buffer),
      })
    );
    tx.feePayer = this.payer.publicKey;
    tx.recentBlockhash = this.svm.latestBlockhash();
    tx.sign(this.payer);
    const result = this.simulateWire(tx.serialize());
    if (result.err || !result.returnData) {
      throw new Error(`GetMinimumDelegation failed: ${result.err}\n${result.logs.join("\n")}`);
    }
    const value = Number(Buffer.from(result.returnData.data[0], "base64").readBigUInt64LE(0));
    return { context: this.context(), value };
  }

  async requestAirdrop(to: PublicKey, lamports: number): Promise<string> {
    this.fund(to, BigInt(lamports));
    const signature = bs58.encode(Keypair.generate().secretKey.subarray(0, 64));
    this.airdrops.add(signature);
    return signature;
  }

  /**
   * Everything is processed synchronously at send time, so confirming is a lookup. A signature
   * this connection never processed is an error rather than a silent success.
   */
  async confirmTransaction(strategyOrSignature: string | { signature: string }, _commitment?: unknown) {
    const signature =
      typeof strategyOrSignature === "string" ? strategyOrSignature : strategyOrSignature.signature;
    if (!this.transactions.has(signature) && !this.airdrops.has(signature)) {
      throw new Error(
        `confirmTransaction: unknown signature ${signature}; LiteSVMConnection only confirms transactions it processed`
      );
    }
    return { context: this.context(), value: { err: null } };
  }

  async getSignatureStatus(sig: string, _config?: unknown) {
    const known = this.transactions.has(sig);
    return {
      context: this.context(),
      value: known ? { slot: Number(this.svm.getClock().slot), confirmations: null, err: null, confirmationStatus: "finalized" as const } : null,
    };
  }

  async getSignatureStatuses(sigs: string[], _config?: unknown) {
    const statuses = await Promise.all(sigs.map((s) => this.getSignatureStatus(s)));
    return { context: this.context(), value: statuses.map((s) => s.value) };
  }

  /** web3.js semantics: a legacy transaction is signed with `signers` here, then sent raw. */
  async sendTransaction(
    transaction: Transaction | VersionedTransaction,
    signersOrOptions?: Signer[] | SendOptions,
    _options?: SendOptions
  ): Promise<string> {
    if ("version" in transaction) {
      return this.sendRawTransaction(transaction.serialize());
    }
    const signers = Array.isArray(signersOrOptions) ? signersOrOptions : [];
    if (signers.length > 0) {
      // signing here anyway, so use the only blockhash the VM accepts
      transaction.recentBlockhash = this.svm.latestBlockhash();
      transaction.sign(...signers);
    } else {
      transaction.recentBlockhash = transaction.recentBlockhash ?? this.svm.latestBlockhash();
    }
    return this.sendRawTransaction(transaction.serialize());
  }

  async sendRawTransaction(rawTransaction: Buffer | Uint8Array | number[], _options?: SendOptions): Promise<string> {
    return this.processWire(rawTransaction instanceof Uint8Array ? rawTransaction : Uint8Array.from(rawTransaction));
  }

  async simulateTransaction(transaction: Transaction | VersionedTransaction, _config?: unknown) {
    const wire =
      "version" in transaction
        ? transaction.serialize()
        : transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
    const value = this.simulateWire(wire);
    return { context: this.context(), value };
  }

  /** Shaped like the RPC response so the suite's event helpers can read `meta.innerInstructions`. */
  async getTransaction(signature: string, _config?: unknown) {
    const meta = this.transactions.get(signature);
    if (!meta) return null;
    const innerInstructions = meta
      .innerInstructions()
      .map((instructions, index) => ({
        index,
        instructions: instructions.map((inner) => {
          const ix = inner.instruction();
          return {
            programIdIndex: ix.programIdIndex(),
            accounts: Array.from(ix.accounts()),
            data: bs58.encode(Buffer.from(ix.data())),
            stackHeight: inner.stackHeight(),
          };
        }),
      }))
      .filter((group) => group.instructions.length > 0);
    // Only what the VM reports: no fee, balances or block time are invented.
    return {
      slot: Number(this.svm.getClock().slot),
      meta: {
        err: null,
        logMessages: meta.logs(),
        innerInstructions,
        computeUnitsConsumed: Number(meta.computeUnitsConsumed()),
      },
      transaction: { signatures: [signature] },
    };
  }

  // --------------------------------------------------------------------------------------------

  private context() {
    return { slot: Number(this.svm.getClock().slot) };
  }

  private accountInfo(publicKey: PublicKey): AccountInfo<Buffer> | null {
    const account = this.svm.getAccount(toAddress(publicKey));
    if (!account.exists) return null;
    return {
      data: Buffer.from(account.data as Uint8Array),
      owner: new PublicKey(account.programAddress),
      lamports: Number(account.lamports),
      executable: account.executable,
      rentEpoch: 0,
    };
  }
}

/** Anchor `Provider` over LiteSVM; a drop-in for `AnchorProvider` in the tests. */
export class LiteSVMProvider implements anchor.Provider {
  readonly connection: Connection;
  readonly client: LiteSVMConnection;
  readonly publicKey: PublicKey;
  readonly opts: ConfirmOptions = { commitment: "confirmed", preflightCommitment: "confirmed" };

  constructor(readonly svm: LiteSVM, readonly wallet: Wallet) {
    this.client = new LiteSVMConnection(svm, wallet.payer);
    this.connection = this.client as unknown as Connection;
    this.publicKey = wallet.publicKey;
  }

  private async prepare(tx: Transaction | VersionedTransaction, signers?: Signer[]): Promise<Uint8Array> {
    if ("version" in tx) {
      if (signers?.length) tx.sign(signers);
      await this.wallet.signTransaction(tx);
      return tx.serialize();
    }
    tx.feePayer = tx.feePayer ?? this.wallet.publicKey;
    tx.recentBlockhash = this.svm.latestBlockhash();
    for (const signer of signers ?? []) tx.partialSign(signer);
    await this.wallet.signTransaction(tx);
    return tx.serialize();
  }

  async sendAndConfirm(tx: Transaction | VersionedTransaction, signers?: Signer[], _opts?: ConfirmOptions): Promise<string> {
    return this.client.processWire(await this.prepare(tx, signers));
  }

  async send(tx: Transaction | VersionedTransaction, signers?: Signer[], opts?: SendOptions): Promise<string> {
    return this.sendAndConfirm(tx, signers, opts);
  }

  async sendAll<T extends Transaction | VersionedTransaction>(
    txWithSigners: { tx: T; signers?: Signer[] }[],
    opts?: ConfirmOptions
  ): Promise<string[]> {
    const signatures: string[] = [];
    for (const { tx, signers } of txWithSigners) signatures.push(await this.sendAndConfirm(tx, signers, opts));
    return signatures;
  }

  /**
   * Like `AnchorProvider.simulate`: signs with `signers` only (not the wallet), runs the
   * transaction without signature verification and throws a `SimulateError`-shaped error, whose
   * `simulationResponse.logs` the tests inspect, when it fails.
   */
  async simulate(
    tx: Transaction | VersionedTransaction,
    signers?: Signer[],
    _commitment?: Commitment,
    includeAccounts?: boolean | PublicKey[]
  ) {
    if (includeAccounts !== undefined) throw new Error("includeAccounts is not supported by LiteSVMProvider");
    let wire: Uint8Array;
    if ("version" in tx) {
      if (signers?.length) tx.sign(signers);
      wire = tx.serialize();
    } else {
      tx.feePayer = tx.feePayer ?? this.wallet.publicKey;
      tx.recentBlockhash = tx.recentBlockhash ?? this.svm.latestBlockhash();
      for (const signer of signers ?? []) tx.partialSign(signer);
      wire = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    }
    const result = this.client.simulateWire(wire);
    if (result.err) {
      throw new LiteSVMSimulateError(
        { err: result.err, logs: result.logs, unitsConsumed: result.unitsConsumed },
        rpcStyleMessage(result.err)
      );
    }
    return { logs: result.logs, unitsConsumed: result.unitsConsumed, returnData: result.returnData };
  }
}
