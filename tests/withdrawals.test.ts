/**
 * Getting SOL out. The Staker program has no withdraw instruction: TruSOL holders exit through
 * the pool's own permissionless WithdrawStake (the SOL withdraw authority is the program's PDA,
 * so WithdrawSol is closed to users), splitting stake out of the reserve or a validator.
 */
import { Keypair, LAMPORTS_PER_SOL, PublicKey, StakeProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import { buildWithdrawSolIx, buildWithdrawStakeIx, recordedTransientStakeSeed, simulateExpectingLog } from "./helpers";
import { TestContext } from "./litesvm";
import { StakeStatus } from "./stake_pool/types";

describe("withdrawals", () => {
  let ctx: TestContext;
  let user: Keypair;
  let userATA: PublicKey;

  beforeEach(async () => {
    ctx = await TestContext.create({ validator: true });
    user = ctx.createUser();
    userATA = await ctx.createPoolTokenAccount(user.publicKey, user);
    await ctx.whitelist(user.publicKey);
    await ctx.deposit(user, 20 * LAMPORTS_PER_SOL, userATA);
  });

  it("Withdrawing SOL directly from the pool fails without the SOL withdraw authority", async () => {
    const tx = new Transaction().add(
      buildWithdrawSolIx(ctx.pool, user.publicKey, userATA, 0.5 * LAMPORTS_PER_SOL, {
        pubkey: ctx.pool.withdrawAuthorityAccount,
        isSigner: false,
      })
    );
    await simulateExpectingLog(ctx.connection, tx, user, [], "SOL withdraw authority signature missing", "direct WithdrawSol");
  });

  it("Withdraws stake from the reserve, regardless of the withdraw authority", async () => {
    // a plain credit to the reserve, for which no pool tokens are minted, is booked by the next
    // maintenance, so the share price leaves 1 and the conversion of pool tokens into stake is
    // exercised below. (The validator stake the owner funded at add_validator does not do
    // this: the deposit refreshes the pool balance first, and on the still empty pool the epoch
    // fee takes that stake whole as pool tokens.) No reward is paid at that first boundary, so the
    // validator still holds exactly the minimum and SPL lets the withdrawal come out of the reserve.
    ctx.fund(ctx.pool.reserveStakeAccount, 1);
    await ctx.moveEpochForwardAndUpdatePool();
    const poolTokens = 0.5 * LAMPORTS_PER_SOL;
    const destination = await ctx.createStakeAccount(user);
    const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);
    const userTokensPre = await ctx.tokenBalance(userATA);
    const sharePricePre = await ctx.sharePrice();
    const poolPre = await ctx.stakePool();
    assert.isAbove(sharePricePre, 1, "the share price must not be 1, or tokens and stake are indistinguishable");

    await ctx.send([buildWithdrawStakeIx(ctx.pool, ctx.pool.reserveStakeAccount, destination, user.publicKey, userATA, poolTokens)], [user]);

    // the stake withdrawn is the pool tokens burned at the pool's exchange rate; the withdrawal fee
    // is taken first, in pool tokens rounded up, as SPL's process_withdraw_stake does
    const fee = ctx.poolInfo.stakePool.stakeWithdrawalFee;
    const feeTokens = (BigInt(poolTokens) * fee.numerator + fee.denominator - 1n) / fee.denominator;
    const expectedStake =
      ((BigInt(poolTokens) - feeTokens) * BigInt(poolPre.totalLamports.toString())) / BigInt(poolPre.poolTokenSupply.toString());
    assert.isBelow(Math.abs((await ctx.sharePrice()) - sharePricePre), 0.000000001, "the share price does not move");
    assert.equal(BigInt(reserveBalancePre - (await ctx.balance(ctx.pool.reserveStakeAccount))), expectedStake);
    assert.equal(userTokensPre - (await ctx.tokenBalance(userATA)), poolTokens, "the pool tokens were burned");
    assert.equal(BigInt(await ctx.balance(destination)), expectedStake + BigInt(ctx.stakeRent));
  });

  it("Withdraws stake from the reserve while no validator holds more than the minimum", async () => {
    const destination = await ctx.createStakeAccount(user);
    const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);

    await ctx.send([buildWithdrawStakeIx(ctx.pool, ctx.pool.reserveStakeAccount, destination, user.publicKey, userATA, 1 * LAMPORTS_PER_SOL)], [user]);

    assert.isBelow(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre);
  });

  it("Withdraws active stake from the validator, including the staking rewards it earned", async () => {
    // the validator stake becomes effective one epoch after it was added, and the pool is current
    await ctx.moveEpochForwardAndUpdatePool();
    // the user also stakes 5 SOL to the validator, which starts activating
    const validatorDeposit = 5 * LAMPORTS_PER_SOL;
    const seeds = { transientSeed: 0, ephemeralSeed: 0 };
    await ctx.depositToValidator(user, validatorDeposit, seeds, userATA);

    // the epoch boundary pays rewards to the effective validator stake; the activating transient earns nothing yet
    ctx.moveEpochForward();
    const totalLamportsPre = Number((await ctx.stakePool()).totalLamports);
    let info = await ctx.validatorInfo();
    assert.equal(Number(info.transient_stake_lamports), validatorDeposit + ctx.stakeRent);
    assert.isAtMost(Number(info.active_stake_lamports), 2 * LAMPORTS_PER_SOL, "1 SOL + rent + some rewards");
    const activePre = Number(info.active_stake_lamports);

    // maintenance merges the transient and books the rewards
    await ctx.updatePool();
    const rewards = Number((await ctx.stakePool()).totalLamports) - totalLamportsPre;
    assert.isAbove(rewards, 0, "the validator stake earned rewards during the epoch");
    info = await ctx.validatorInfo();
    assert.equal(Number(info.transient_stake_lamports), 0);
    assert.equal(Number(info.active_stake_lamports), validatorDeposit + rewards + activePre);

    // withdraw 1.1 pool tokens worth of stake out of the validator stake account
    const poolTokens = 1.1 * LAMPORTS_PER_SOL;
    const destination = await ctx.createStakeAccount(user);
    const validatorBalancePre = await ctx.balance(ctx.validatorStakeAccount);
    const userTokensPre = await ctx.tokenBalance(userATA);
    const sharePricePre = await ctx.sharePrice();

    await ctx.send([buildWithdrawStakeIx(ctx.pool, ctx.validatorStakeAccount, destination, user.publicKey, userATA, poolTokens)], [user]);

    const expectedStake = Math.floor(poolTokens * sharePricePre);
    const fees = Math.round((expectedStake * Number(ctx.poolInfo.stakePool.stakeWithdrawalFee.numerator)) / Number(ctx.poolInfo.stakePool.stakeWithdrawalFee.denominator));
    assert.isBelow(Math.abs((await ctx.sharePrice()) - sharePricePre), 0.000000001, "the share price does not move");
    assert.equal(validatorBalancePre - (await ctx.balance(ctx.validatorStakeAccount)) + fees, expectedStake);
    assert.equal(userTokensPre - (await ctx.tokenBalance(userATA)), poolTokens, "the pool tokens were burned");
    assert.equal(await ctx.balance(destination), expectedStake - fees + ctx.stakeRent);

    // the user deactivates the withdrawn stake and, once it has cooled down, withdraws it to their wallet
    await ctx.provider.sendAndConfirm(StakeProgram.deactivate({ stakePubkey: destination, authorizedPubkey: user.publicKey }), [user]);
    ctx.moveEpochForward(2);
    const userBalancePre = await ctx.balance(user.publicKey);
    const stakeBalance = await ctx.balance(destination);
    await ctx.provider.sendAndConfirm(
      StakeProgram.withdraw({ stakePubkey: destination, authorizedPubkey: user.publicKey, toPubkey: user.publicKey, lamports: stakeBalance }),
      [user]
    );
    assert.equal(await ctx.balance(user.publicKey), userBalancePre + stakeBalance);
    assert.equal(await ctx.balance(destination), 0);
  });

  it("Withdrawing stake when the pool is not updated fails", async () => {
    // a new epoch without the maintenance leaves the pool stale
    ctx.moveEpochForward();
    const poolTokens = 10 * LAMPORTS_PER_SOL;
    assert.isBelow(poolTokens * (await ctx.sharePrice()), (await ctx.balance(ctx.pool.reserveStakeAccount)) + 2 * LAMPORTS_PER_SOL, "the reserve could cover it");
    const destination = await ctx.createStakeAccount(user);

    const tx = new Transaction().add(buildWithdrawStakeIx(ctx.pool, ctx.pool.reserveStakeAccount, destination, user.publicKey, userATA, poolTokens));
    await simulateExpectingLog(
      ctx.connection,
      tx,
      user,
      [],
      "Error: First update old validator stake account balances and then pool stake balance",
      "WithdrawStake on a stale pool"
    );
  });

  it("Withdrawing stake from the reserve fails while the validator holds more than the minimum", async () => {
    // once the validator holds real stake, exits must come out of the validator, not the reserve
    await ctx.increaseStake(5 * LAMPORTS_PER_SOL);
    const transient = ctx.transientAt(recordedTransientStakeSeed(await ctx.validatorInfo()));
    assert.equal(await ctx.balance(transient), 5 * LAMPORTS_PER_SOL + ctx.stakeRent, "the stake and the rent moved to the transient");
    await ctx.moveEpochForwardAndUpdatePool();
    const destination = await ctx.createStakeAccount(user);

    const tx = new Transaction().add(buildWithdrawStakeIx(ctx.pool, ctx.pool.reserveStakeAccount, destination, user.publicKey, userATA, 10 * LAMPORTS_PER_SOL));
    await simulateExpectingLog(
      ctx.connection,
      tx,
      user,
      [],
      "Error: The lamports in the validator stake account is not equal to the minimum",
      "WithdrawStake from the reserve"
    );
  });

  // SPL Stake Pool v2.2.0 (on mainnet since 2026-11-15, the build in tests/litesvm/fixtures) only counts a
  // validator as still having withdrawable active or transient stake above
  // `rent + 2 × minimum delegation + lamports per pool token`, the margin that lets a split leave both halves
  // at the minimum delegation (1 SOL under the Core BPF stake program). v2.1.0 used a single minimum delegation.
  // Pays the validator a 50% reward so that it holds ~1.5 SOL + rent: above the old bar and below the new one.
  const fundValidatorBetweenOneAndTwoMinimums = async () => {
    // the validator stake becomes effective one epoch after it was added and earns from the boundary after that
    await ctx.moveEpochForwardAndUpdatePool();
    ctx.moveEpochForward(1, 5000);
    await ctx.updatePool();

    const minimumDelegation = (await ctx.connection.getStakeMinimumDelegation()).value;
    const pool = await ctx.stakePool();
    const totalLamports = BigInt(pool.totalLamports.toString());
    const poolTokenSupply = BigInt(pool.poolTokenSupply.toString());
    const lamportsPerPoolToken = Number((totalLamports + poolTokenSupply - 1n) / poolTokenSupply);
    const active = Number((await ctx.validatorInfo()).active_stake_lamports);
    assert.isAbove(active, ctx.stakeRent + minimumDelegation + lamportsPerPoolToken, "v2.1.0 would still see withdrawable stake on the validator");
    assert.isAtMost(active, ctx.stakeRent + 2 * minimumDelegation + lamportsPerPoolToken, "v2.2.0 does not");
    return { active, lamportsPerPoolToken, totalLamports, poolTokenSupply };
  };

  it("Withdraws stake from the reserve while no validator holds twice the minimum delegation (stake pool v2.2.0)", async () => {
    await fundValidatorBetweenOneAndTwoMinimums();
    const destination = await ctx.createStakeAccount(user);
    const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);

    await ctx.send([buildWithdrawStakeIx(ctx.pool, ctx.pool.reserveStakeAccount, destination, user.publicKey, userATA, 1 * LAMPORTS_PER_SOL)], [user]);

    assert.isBelow(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre);
  });

  it("Withdrawing part of a validator account below twice the minimum delegation fails, it must be taken whole (stake pool v2.2.0)", async () => {
    await fundValidatorBetweenOneAndTwoMinimums();
    const destination = await ctx.createStakeAccount(user);

    const tx = new Transaction().add(buildWithdrawStakeIx(ctx.pool, ctx.validatorStakeAccount, destination, user.publicKey, userATA, 0.2 * LAMPORTS_PER_SOL));
    await simulateExpectingLog(
      ctx.connection,
      tx,
      user,
      [],
      "Cannot withdraw a whole account worth",
      "partial WithdrawStake from a validator below twice the minimum delegation"
    );
  });

  it("Takes a validator account whole once it holds less than twice the minimum delegation (stake pool v2.2.0)", async () => {
    const { active, lamportsPerPoolToken, totalLamports, poolTokenSupply } = await fundValidatorBetweenOneAndTwoMinimums();
    const balance = await ctx.balance(ctx.validatorStakeAccount);
    assert.equal(balance, active, "the validator list is current");

    // the whole account goes when the pool tokens, less the withdrawal fee, are worth between the account's
    // balance and the balance plus one pool token's lamports: SPL rounds the fee up and the conversion down
    const fee = ctx.poolInfo.stakePool.stakeWithdrawalFee;
    const feeNumerator = BigInt(fee.numerator.toString());
    const feeDenominator = BigInt(fee.denominator.toString());
    const lamportsFor = (poolTokens: bigint) => {
      const feeTokens = (poolTokens * feeNumerator + feeDenominator - 1n) / feeDenominator;
      return ((poolTokens - feeTokens) * totalLamports) / poolTokenSupply;
    };
    let poolTokens = (BigInt(balance) * poolTokenSupply * feeDenominator) / (totalLamports * (feeDenominator - feeNumerator)) - 10n;
    while (lamportsFor(poolTokens) < BigInt(balance)) poolTokens++;
    assert.isAtMost(Number(lamportsFor(poolTokens) - BigInt(balance)), lamportsPerPoolToken, "the first amount at or above the balance is within the margin");
    const destination = await ctx.createStakeAccount(user);

    await ctx.send([buildWithdrawStakeIx(ctx.pool, ctx.validatorStakeAccount, destination, user.publicKey, userATA, Number(poolTokens))], [user]);

    assert.equal(await ctx.balance(ctx.validatorStakeAccount), 0, "the validator stake account was emptied");
    assert.equal(await ctx.balance(destination), balance + ctx.stakeRent, "the user holds the whole account");
    const info = await ctx.validatorInfo();
    assert.equal(Number(info.active_stake_lamports), 0);
    assert.equal(info.status, StakeStatus.ReadyForRemoval, "the validator is marked for removal");
  });
});
