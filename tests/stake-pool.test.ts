/**
 * The SPL stake pool itself, driven directly rather than through the Staker program: its
 * lifecycle from creation to withdrawal, the share price across an epoch, and the pool token.
 */
import * as anchor from "@coral-xyz/anchor";
import * as borsh from "borsh";
import { createPoolTokenMetadata } from "@solana/spl-stake-pool";
import { createTransferInstruction, getAccount } from "@solana/spl-token";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import {
  StakePoolFees,
  buildAddValidatorToPoolIx,
  buildDepositSolIx,
  buildIncreaseValidatorStakeIx,
  buildUpdateStakePoolBalanceIx,
  buildUpdateValidatorListBalanceIx,
  buildWithdrawSolIx,
} from "./helpers";
import { DataV2, DataV2Schema } from "./stake_pool/types";
import { MPL_TOKEN_METADATA_PROGRAM_ID, TestContext } from "./litesvm";

describe("stake pool", () => {
  let ctx: TestContext;
  let user: Keypair;
  let userATA: PublicKey;

  describe("lifecycle", () => {
    // A pool run by keypairs rather than the program, with SPL's open defaults: no SOL deposit
    // authority (anyone can DepositSol) and no SOL withdraw authority (anyone can WithdrawSol).
    const FEES: StakePoolFees = {
      epochFee: { numerator: 5, denominator: 100 },
      withdrawalFee: { numerator: 0, denominator: 100 },
      depositFee: { numerator: 1, denominator: 100 },
    };
    const MAX_VALIDATORS = 100;
    const TRANSIENT_SEED = 1;
    let transient: PublicKey;

    beforeEach(async () => {
      ctx = await TestContext.create({
        pool: { fees: FEES, maxValidators: MAX_VALIDATORS, programIsStaker: false, depositAuthority: false, solWithdrawAuthority: false },
      });
      user = ctx.createUser();
      userATA = await ctx.createPoolTokenAccount(user.publicKey, user);
      transient = ctx.transientAt(TRANSIENT_SEED);
    });

    // the steps of the lifecycle, each building on the previous ones
    const addValidator = async () => {
      // fund the reserve with what the new validator stake account needs
      await ctx.send([
        SystemProgram.transfer({ fromPubkey: ctx.owner.publicKey, toPubkey: ctx.pool.reserveStakeAccount, lamports: 1 * LAMPORTS_PER_SOL + ctx.stakeRent }),
      ]);
      await ctx.send([buildAddValidatorToPoolIx(ctx.pool, ctx.poolStaker.publicKey, ctx.voteAccount)], [ctx.poolStaker]);
    };
    const deposit3Sol = () => ctx.send([buildDepositSolIx(ctx.pool, user.publicKey, userATA, 3 * LAMPORTS_PER_SOL)], [user]);
    const increase2Sol = () =>
      ctx.send([buildIncreaseValidatorStakeIx(ctx.pool, ctx.poolStaker.publicKey, ctx.voteAccount, 2 * LAMPORTS_PER_SOL, TRANSIENT_SEED)], [ctx.poolStaker]);
    const updateList = () =>
      ctx.send([
        buildUpdateValidatorListBalanceIx(
          ctx.voteAccount,
          ctx.pool.stakePoolAccount,
          ctx.pool.withdrawAuthorityAccount,
          ctx.pool.validatorListAccount,
          ctx.pool.reserveStakeAccount,
          TRANSIENT_SEED
        ),
      ]);
    const updateBalance = () => ctx.send([buildUpdateStakePoolBalanceIx(ctx.pool)]);
    const stakedAndUpdated = async () => {
      await addValidator();
      await deposit3Sol();
      await increase2Sol();
      ctx.moveEpochForward();
      await updateList();
      await updateBalance();
    };

    it("Creates a stake pool with no balance and no supply", async () => {
      const pool = await ctx.stakePool();
      assert.equal(Number(pool.totalLamports), 0);
      assert.equal(Number(pool.poolTokenSupply), 0);
      assert.equal(await ctx.tokenBalance(ctx.pool.feesTokenAccount), 0);
      assert.equal((await ctx.validatorList()).header.max_validators, MAX_VALIDATORS);
    });

    it("Adds a validator to the stake pool", async () => {
      await addValidator();
      // the 1 SOL used to fund the validator stake account is not accounted for until the next update
      assert.equal(Number((await ctx.stakePool()).totalLamports), 0);
      assert.equal((await ctx.validatorList()).validators.length, 1);
    });

    it("Deposits 3 SOL into the stake pool", async () => {
      await addValidator();
      const depositLamports = 3 * LAMPORTS_PER_SOL;
      const poolPre = await ctx.stakePool();
      assert.equal(Number(poolPre.totalLamports), 0);
      assert.equal(Number(poolPre.poolTokenSupply), 0);
      assert.equal((await ctx.balance(ctx.pool.reserveStakeAccount)) - ctx.stakeRent, 0, "the reserve holds only its rent");
      assert.equal(await ctx.tokenBalance(ctx.pool.feesTokenAccount), 0);
      assert.equal(await ctx.tokenBalance(userATA), 0);

      await deposit3Sol();

      assert.isAbove(await ctx.tokenBalance(userATA), 0, "the user received pool tokens");
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), depositLamports + ctx.stakeRent);
      assert.equal(await ctx.tokenBalance(ctx.pool.feesTokenAccount), depositLamports / 100, "the manager received the 1% deposit fee");
      const pool = await ctx.stakePool();
      assert.equal(Number(pool.totalLamports), depositLamports);
      assert.equal(Number(pool.poolTokenSupply), depositLamports);
      assert.equal(await ctx.sharePrice(), 1);
    });

    it("Increases validator stake by 2 SOL", async () => {
      await addValidator();
      await deposit3Sol();
      assert.equal(Number((await ctx.stakePool()).totalLamports), 3 * LAMPORTS_PER_SOL);

      await increase2Sol();

      assert.equal(Number((await ctx.stakePool()).totalLamports), 3 * LAMPORTS_PER_SOL, "the pool balance does not change");
      assert.equal((await ctx.balance(transient)) - ctx.stakeRent, 2 * LAMPORTS_PER_SOL, "the stake sits in the transient account");
    });

    it("Updates validator list balance", async () => {
      await addValidator();
      await deposit3Sol();
      await increase2Sol();
      ctx.moveEpochForward();
      const transientStake = (await ctx.balance(transient)) - ctx.stakeRent;
      const stakeBalancePre = (await ctx.balance(ctx.validatorStakeAccount)) - ctx.stakeRent;
      assert.equal(transientStake, 2 * LAMPORTS_PER_SOL);
      assert.equal(stakeBalancePre, 1 * LAMPORTS_PER_SOL);
      assert.equal(Number((await ctx.stakePool()).totalLamports), 3 * LAMPORTS_PER_SOL);

      await updateList();

      // the activated transient was merged into the validator stake account
      assert.equal((await ctx.balance(ctx.validatorStakeAccount)) - ctx.stakeRent, stakeBalancePre + transientStake);
      assert.isNull(await ctx.connection.getAccountInfo(transient), "the transient stake account is gone");
      // the pool balance and share price only move at UpdateStakePoolBalance
      assert.equal(Number((await ctx.stakePool()).totalLamports), 3 * LAMPORTS_PER_SOL);
      assert.equal(await ctx.sharePrice(), 1);
    });

    it("Updates stake pool balance and share price", async () => {
      await addValidator();
      await deposit3Sol();
      await increase2Sol();
      ctx.moveEpochForward();
      await updateList();
      const feesPre = await ctx.tokenBalance(ctx.pool.feesTokenAccount);
      assert.equal(await ctx.sharePrice(), 1);

      await updateBalance();

      const stakeBalance = (await ctx.balance(ctx.validatorStakeAccount)) - ctx.stakeRent;
      assert.equal(stakeBalance, 3 * LAMPORTS_PER_SOL);
      // the pool now accounts for the validator stake and for the 1 SOL + rent that funded the validator
      assert.equal(Number((await ctx.stakePool()).totalLamports), stakeBalance + 1 * LAMPORTS_PER_SOL + ctx.stakeRent);
      assert.isAbove(await ctx.tokenBalance(ctx.pool.feesTokenAccount), feesPre, "the manager received the epoch fee");
      assert.isAbove(await ctx.sharePrice(), 1);
    });

    it("Withdraws 0.5 pool tokens worth of SOL from the reserve", async () => {
      await stakedAndUpdated();
      const poolTokens = 0.5 * LAMPORTS_PER_SOL;
      const totalPre = Number((await ctx.stakePool()).totalLamports);
      const reservePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      const userBalancePre = await ctx.balance(user.publicKey);
      const userTokensPre = await ctx.tokenBalance(userATA);
      const sharePricePre = await ctx.sharePrice();

      await ctx.send([buildWithdrawSolIx(ctx.pool, user.publicKey, userATA, poolTokens)], [user]);

      // the SOL withdrawn is the pool tokens burned at the share price, which does not move
      const expectedSol = Math.floor(poolTokens * sharePricePre);
      assert.isBelow(Math.abs((await ctx.sharePrice()) - sharePricePre), 0.000000001, "the share price does not move");
      assert.equal(totalPre - Number((await ctx.stakePool()).totalLamports), expectedSol);
      assert.equal(reservePre - (await ctx.balance(ctx.pool.reserveStakeAccount)), expectedSol);
      assert.equal(userTokensPre - (await ctx.tokenBalance(userATA)), poolTokens, "the pool tokens were burned");
      assert.equal((await ctx.balance(user.publicKey)) - userBalancePre, expectedSol);
    });

    it("Share price increases when the epoch changes", async () => {
      await stakedAndUpdated();
      const sharePricePre = await ctx.sharePrice();

      // the validator stake earns rewards over the epoch, and maintenance books them
      ctx.moveEpochForward();
      await updateList();
      await updateBalance();

      assert.isAbove(await ctx.sharePrice(), sharePricePre);
    });

    it("Decodes the pool validator list", async () => {
      await stakedAndUpdated();
      ctx.moveEpochForward();
      await updateList();
      await updateBalance();

      const list = await ctx.validatorList();
      assert.equal(list.header.max_validators, MAX_VALIDATORS);
      assert.equal(list.validators.length, 1);
      const validator = list.validators[0];
      assert.equal(validator.vote_account_address.toBase58(), ctx.voteAccount.toBase58());
      assert.isAbove(Number(validator.active_stake_lamports), 3 * LAMPORTS_PER_SOL + ctx.stakeRent, "includes the staking rewards");
      assert.equal(Number(validator.transient_stake_lamports), 0);
      assert.equal(validator.status, 0);
      assert.equal(Number(validator.last_update_epoch), ctx.epoch());
    });
  });

  describe("pool token", () => {
    const NAME = "Tru SOL Token";
    const SYMBOL = "TruSOL";
    const URI = "https://trufin.io";

    beforeEach(async () => {
      ctx = await TestContext.create({ pool: true });
    });

    const createMetadata = async () => {
      // the manager creates the metadata; the wallet pays for it
      const { instructions } = await createPoolTokenMetadata(ctx.connection as any, ctx.pool.stakePoolAccount, ctx.owner.publicKey, NAME, SYMBOL, URI);
      return ctx.provider.sendAndConfirm(new Transaction().add(...instructions), [ctx.manager]);
    };

    it("Creates the TruSOL metadata", async () => {
      assert.ok(await createMetadata());
    });

    it("Fetches the TruSOL metadata", async () => {
      await createMetadata();
      const [metadataPda] = PublicKey.findProgramAddressSync(
        [Buffer.from("metadata"), MPL_TOKEN_METADATA_PROGRAM_ID.toBuffer(), ctx.pool.poolMintAccount.toBuffer()],
        MPL_TOKEN_METADATA_PROGRAM_ID
      );
      const account = await ctx.connection.getAccountInfo(metadataPda);
      const metadata = borsh.deserializeUnchecked(DataV2Schema, DataV2, account.data.slice(69));
      assert.equal(metadata.name, NAME);
      assert.equal(metadata.symbol, SYMBOL);
      assert.equal(metadata.uri, URI);
    });

    it("Can transfer tokens between users", async () => {
      // the wallet deposits 10 SOL to get some TruSOL
      const sender = ctx.owner;
      await ctx.whitelist(sender.publicKey);
      const senderATA = await ctx.createPoolTokenAccount(sender.publicKey);
      await ctx.deposit(sender.payer, 10 * LAMPORTS_PER_SOL, senderATA);
      const senderBalancePre = await ctx.tokenBalance(senderATA);

      const recipient = Keypair.generate().publicKey;
      const recipientATA = await ctx.createPoolTokenAccount(recipient);

      const amount = 2 * LAMPORTS_PER_SOL;
      const signature = await anchor.web3.sendAndConfirmTransaction(
        ctx.connection,
        new Transaction().add(createTransferInstruction(senderATA, recipientATA, sender.publicKey, amount, [])),
        [sender.payer]
      );
      assert.ok(signature);

      assert.equal(await ctx.tokenBalance(senderATA), senderBalancePre - amount);
      assert.equal(await ctx.tokenBalance(recipientATA), amount);
      const recipientAccount = await getAccount(ctx.connection, recipientATA);
      assert.isTrue(recipientAccount.owner.equals(recipient), "the recipient owns the account the tokens landed in");
      assert.isTrue(recipientAccount.mint.equals(ctx.pool.poolMintAccount));
    });
  });
});
