/**
 * Putting SOL to work: deposits through the program (plain, to a specific validator, and
 * atomically with a third-party onboarding), and the stake manager moving stake between the
 * reserve and the validator across epochs.
 */
import { BN } from "@coral-xyz/anchor";
import { Authorized, Keypair, LAMPORTS_PER_SOL, PublicKey, StakeProgram, SystemProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import {
  buildDepositSolIx,
  buildUpdateStakePoolBalanceIx,
  recordedTransientStakeSeed,
  recordedValidatorSeed,
  simulateExpectingLog,
  updateValidatorListBalance,
} from "./helpers";
import { TestContext, assertAccountClosed, assertEvent, expectError } from "./litesvm";

describe("staking", () => {
  let ctx: TestContext;
  let user: Keypair;
  let userATA: PublicKey;

  const thirdPartyUserPda = (user: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("third_party_user"), user.toBuffer()], ctx.program.programId)[0];
  const userStatusPda = (user: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("user"), user.toBuffer()], ctx.program.programId)[0];

  beforeEach(async () => {
    ctx = await TestContext.create({ validator: true });
    user = ctx.createUser();
    userATA = await ctx.createPoolTokenAccount(user.publicKey, user);
  });

  describe("deposit", () => {
    it("Deposit for a non-whitelisted user should fail", async () => {
      await expectError(ctx.deposit(user, 20 * LAMPORTS_PER_SOL, userATA), "UserNotWhitelisted");
    });

    it("Deposit SOL to the stake pool", async () => {
      await ctx.whitelist(user.publicKey);
      const userBalancePre = await ctx.balance(user.publicKey);
      const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      assert.equal(await ctx.tokenBalance(userATA), 0);

      const depositAmount = 20 * LAMPORTS_PER_SOL;
      await ctx.deposit(user, depositAmount, userATA);

      // the user's SOL went to the pool reserve, and the user holds pool tokens for it
      assert.equal(await ctx.balance(user.publicKey), userBalancePre - depositAmount);
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre + depositAmount);
      assert.isAbove(await ctx.tokenBalance(userATA), 0);
    });

    it("Emits the Deposited event", async () => {
      await ctx.whitelist(user.publicKey);
      const depositAmount = 1 * LAMPORTS_PER_SOL;
      const sig = await ctx.deposit(user, depositAmount, userATA);
      await assertEvent(ctx.program, sig, "deposited", { amount: new BN(depositAmount) });
    });

    it("Deposit SOL directly to the stake pool fails without the deposit authority", async () => {
      await ctx.whitelist(user.publicKey);
      // the pool's SOL deposit authority is the program's deposit PDA, which only the program can sign for
      const tx = new Transaction().add(
        buildDepositSolIx(ctx.pool, user.publicKey, userATA, 3 * LAMPORTS_PER_SOL, {
          pubkey: ctx.pool.depositAuthorityAccount,
          isSigner: false,
        })
      );
      await simulateExpectingLog(ctx.connection, tx, user, [], "SOL Deposit authority signature missing", "direct DepositSol");
    });

    it("Deposit SOL to a specific validator", async () => {
      await ctx.whitelist(user.publicKey);
      const depositAmount = 5 * LAMPORTS_PER_SOL;
      const { transientSeed, ephemeralSeed } = await ctx.resolveSeeds({ transientSeed: 0, ephemeralSeed: 0 });
      const transient = ctx.transientAt(transientSeed);

      const userTokensPre = await ctx.tokenBalance(userATA);
      const userBalancePre = await ctx.balance(user.publicKey);
      const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      assert.equal(await ctx.balance(transient), 0, "no transient stake before the deposit");

      const sig = await ctx.depositToValidator(user, depositAmount, { transientSeed, ephemeralSeed }, userATA);
      await assertEvent(ctx.program, sig, "depositedToSpecificValidator", {
        amount: new BN(depositAmount),
        validator: ctx.voteAccount,
      });

      // the user paid the deposit and the transient stake account's rent
      assert.equal(await ctx.balance(user.publicKey), userBalancePre - depositAmount - ctx.stakeRent);
      // nothing went through the reserve
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre);
      // the deposit is activating on the validator
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), depositAmount + ctx.stakeRent);
      assert.isAbove(await ctx.tokenBalance(userATA), userTokensPre);
    });

    it("Deposit SOL to a specific validator whose stake is active", async () => {
      await ctx.whitelist(user.publicKey);
      // the validator stake added with the pool is active from the next epoch
      await ctx.moveEpochForwardAndUpdatePool();

      const depositAmount = 5 * LAMPORTS_PER_SOL;
      await ctx.depositToValidator(user, depositAmount, {}, userATA);
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), depositAmount + ctx.stakeRent);
    });

    it("Deposit SOL to a specific validator fails once the validator stake is deactivating or inactive", async () => {
      await ctx.whitelist(user.publicKey);
      await ctx.moveEpochForwardAndUpdatePool();
      // what the permissionless DeactivateDelinquent does to a validator delinquent for 5 epochs
      ctx.client.deactivateStake(ctx.validatorStakeAccount);

      await expectError(ctx.depositToValidator(user, 5 * LAMPORTS_PER_SOL, {}, userATA), "ValidatorStakeNotActive");
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), 0, "no transient stake was created");

      // with no transient that cannot merge, the next epoch's merge-mode update goes through
      await ctx.moveEpochForwardAndUpdatePool();
      assert.equal((await ctx.stakePool()).lastUpdateEpoch.toString(), ctx.epoch().toString());

      // the validator stake is now inactive, and deposits to it are still rejected
      await expectError(ctx.depositToValidator(user, 5 * LAMPORTS_PER_SOL, {}, userATA), "ValidatorStakeNotActive");
    });

    it("Deposit SOL to a specific validator fails when another active stake account stands in for a deactivated validator stake", async () => {
      await ctx.whitelist(user.publicKey);
      await ctx.moveEpochForwardAndUpdatePool();

      // a stake account of the user's own: stake-program owned, delegated to the same validator, not deactivating
      const substitute = Keypair.generate();
      await ctx.send(
        [
          ...StakeProgram.createAccount({
            fromPubkey: user.publicKey,
            stakePubkey: substitute.publicKey,
            authorized: new Authorized(user.publicKey, user.publicKey),
            lamports: 5 * LAMPORTS_PER_SOL,
          }).instructions,
          ...StakeProgram.delegate({ stakePubkey: substitute.publicKey, authorizedPubkey: user.publicKey, votePubkey: ctx.voteAccount }).instructions,
        ],
        [user, substitute]
      );
      ctx.client.deactivateStake(ctx.validatorStakeAccount);

      // it passes the Staker's check, and the Stake Pool rejects it: InvalidStakeAccountAddress (0xf)
      const { transientSeed, ephemeralSeed } = await ctx.resolveSeeds();
      await expectError(
        ctx.program.methods
          .depositToSpecificValidator(new BN(LAMPORTS_PER_SOL), transientSeed, ephemeralSeed)
          .accounts({
            ...ctx.depositToValidatorAccounts(user.publicKey, userATA, transientSeed, ephemeralSeed),
            validatorStakeAccount: substitute.publicKey,
          })
          .signers([user])
          .rpc(),
        0xf
      );
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), 0, "no transient stake was created");
    });

    describe("a reserve credit made earlier in the epoch is priced in before the deposit mints", () => {
      const credit = 5 * LAMPORTS_PER_SOL;
      const depositAmount = 10 * LAMPORTS_PER_SOL;
      type Path = "deposit" | "deposit_to_specific_validator";

      /**
       * On `c`: an incumbent deposit, then a plain transfer to the reserve with no pool update (how
       * the validator's rewards used to arrive), then a fresh whitelisted user deposits
       * through `path`, after an UpdateStakePoolBalance of its own when `updateFirst`. Returns the
       * pool tokens the deposit minted, and the pool's total_lamports before and after it.
       */
      async function depositAfterReserveCredit(c: TestContext, path: Path, updateFirst: boolean) {
        const incumbent = c.createUser();
        await c.whitelist(incumbent.publicKey);
        await c.deposit(incumbent, 20 * LAMPORTS_PER_SOL);
        await c.send([SystemProgram.transfer({ fromPubkey: c.owner.publicKey, toPubkey: c.pool.reserveStakeAccount, lamports: credit })]);
        if (updateFirst) await c.send([buildUpdateStakePoolBalanceIx(c.pool)]);

        const depositor = c.createUser();
        await c.whitelist(depositor.publicKey);
        const ata = await c.createPoolTokenAccount(depositor.publicKey, depositor);
        const totalBefore = Number((await c.stakePool()).totalLamports);
        if (path === "deposit") await c.deposit(depositor, depositAmount, ata);
        else await c.depositToValidator(depositor, depositAmount, {}, ata);
        return { minted: await c.tokenBalance(ata), totalBefore, totalAfter: Number((await c.stakePool()).totalLamports) };
      }

      for (const path of ["deposit", "deposit_to_specific_validator"] as Path[]) {
        it(`through ${path}`, async () => {
          const credited = await depositAfterReserveCredit(ctx, path, false);
          const control = await depositAfterReserveCredit(await TestContext.create({ validator: true }), path, true);

          // the deposit folded the credit into total_lamports (DepositSol also takes the transient
          // stake account's rent on the validator path)
          const deposited = path === "deposit" ? depositAmount : depositAmount + ctx.stakeRent;
          assert.equal(credited.totalAfter, credited.totalBefore + credit + deposited);
          // and minted exactly what a deposit after a pool update mints, not the extra tokens of the
          // mint at the stale cached total
          assert.equal(credited.minted, control.minted);
        });
      }
    });

    it("Deposit SOL to a non-existing validator should fail", async () => {
      await ctx.whitelist(user.publicKey);
      const unknownValidator = Keypair.generate().publicKey;
      const { transientSeed, ephemeralSeed } = await ctx.resolveSeeds({ transientSeed: 0, ephemeralSeed: 0 });
      await expectError(
        ctx.program.methods
          .depositToSpecificValidator(new BN(5 * LAMPORTS_PER_SOL), transientSeed, ephemeralSeed)
          .accounts({
            ...ctx.depositToValidatorAccounts(user.publicKey, userATA, transientSeed, ephemeralSeed),
            validatorVoteAccount: unknownValidator,
          })
          .signers([user])
          .rpc(),
        `Vote account ${unknownValidator} not found in stake pool`
      );
    });
  });

  describe("the pool balance refresh in deposit", () => {
    beforeEach(async () => {
      await ctx.whitelist(user.publicKey);
      const incumbent = ctx.createUser();
      await ctx.whitelist(incumbent.publicKey);
      await ctx.deposit(incumbent, 20 * LAMPORTS_PER_SOL);
    });

    const depositWith = (validatorList: PublicKey) =>
      ctx.program.methods
        .deposit(new BN(LAMPORTS_PER_SOL))
        .accounts({ ...ctx.depositAccounts(user.publicKey, userATA), validatorList })
        .signers([user])
        .rpc();

    it("rejects a validator list that is not the pool's", async () => {
      // InvalidValidatorStakeList (0x8), from the UpdateStakePoolBalance CPI
      for (const wrong of [Keypair.generate().publicKey, ctx.pool.stakePoolAccount, ctx.pool.reserveStakeAccount]) {
        await expectError(depositWith(wrong), 0x8);
      }
      assert.equal(await ctx.tokenBalance(userATA), 0);
    });

    it("prices in a reserve credit even when the depositor appends the pool update to the deposit", async () => {
      await ctx.send([SystemProgram.transfer({ fromPubkey: ctx.owner.publicKey, toPubkey: ctx.pool.reserveStakeAccount, lamports: 5 * LAMPORTS_PER_SOL })]);
      const stale = await ctx.stakePool();
      const depositIx = await ctx.program.methods
        .deposit(new BN(10 * LAMPORTS_PER_SOL))
        .accounts(ctx.depositAccounts(user.publicKey, userATA))
        .instruction();
      await ctx.send([depositIx, buildUpdateStakePoolBalanceIx(ctx.pool)], [user]);

      const fresh = await ctx.stakePool();
      // the mint at the stale cached total, from before the credit
      const staleMint = (10 * LAMPORTS_PER_SOL * Number(stale.poolTokenSupply)) / Number(stale.totalLamports);
      assert.isBelow(await ctx.tokenBalance(userATA), 0.9 * staleMint, "the credit was in the total before the mint");
      assert.equal(Number(fresh.totalLamports), Number(stale.totalLamports) + 15 * LAMPORTS_PER_SOL);
    });

    for (const path of ["deposit", "deposit_to_specific_validator"] as const) {
      const depositThrough = () =>
        path === "deposit"
          ? ctx.deposit(user, LAMPORTS_PER_SOL, userATA)
          : ctx.depositToValidator(user, LAMPORTS_PER_SOL, {}, userATA);

      it(`${path} fails with StakeListOutOfDate in a new epoch until the validator list is updated`, async () => {
        ctx.moveEpochForward();
        await expectError(depositThrough(), 0x10);
      });

      it(`${path} completes the pool's epoch update once the validator list is updated`, async () => {
        ctx.moveEpochForward();
        const info = await ctx.validatorInfo();
        await updateValidatorListBalance(
          ctx.provider,
          ctx.voteAccount,
          ctx.pool.stakePoolAccount,
          ctx.pool.withdrawAuthorityAccount,
          ctx.pool.validatorListAccount,
          ctx.pool.reserveStakeAccount,
          recordedTransientStakeSeed(info),
          recordedValidatorSeed(info)
        );
        assert.isBelow(Number((await ctx.stakePool()).lastUpdateEpoch), ctx.epoch(), "the pool is still behind");

        await depositThrough();
        assert.equal(Number((await ctx.stakePool()).lastUpdateEpoch), ctx.epoch());
        // the validator path also goes on to stake the deposit
        const staked = path === "deposit" ? 0 : LAMPORTS_PER_SOL + ctx.stakeRent;
        assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), staked);
      });
    }
  });

  describe("third-party onboarding and deposit", () => {
    let custodian: Keypair;

    const onboardIx = () =>
      ctx.program.methods.thirdPartyAddUserToWhitelist(user.publicKey).accountsPartial({ signer: custodian.publicKey }).instruction();
    const depositIx = (lamports: number) =>
      ctx.program.methods.deposit(new BN(lamports)).accountsPartial(ctx.depositAccounts(user.publicKey, userATA)).instruction();

    beforeEach(async () => {
      custodian = ctx.createUser();
      await ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
    });

    it("Onboards and deposits for a fresh user in a single atomic transaction", async () => {
      const depositAmount = 10 * LAMPORTS_PER_SOL;

      // ix1: the custodian whitelists the user; ix2: the user deposits
      const sig = await ctx.provider.sendAndConfirm(new Transaction().add(await onboardIx(), await depositIx(depositAmount)), [custodian, user]);

      // the user is owned by the custodian and whitelisted
      const claim = await ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey));
      assert.strictEqual(claim.agent.toString(), custodian.publicKey.toString());
      const status = await ctx.program.account.userStatus.fetch(userStatusPda(user.publicKey));
      assert.equal(JSON.stringify(status.status), JSON.stringify({ whitelisted: {} }));

      // the deposit minted pool tokens to the user
      assert.isAbove(await ctx.tokenBalance(userATA), 0, "user should hold pool tokens");

      // the whitelisting event carries the custodian as the KYC attestation
      await assertEvent(ctx.program, sig, "thirdPartyWhitelistingStatusChanged", {
        user: user.publicKey,
        agent: custodian.publicKey,
        oldStatus: { none: {} },
        newStatus: { whitelisted: {} },
      });

      // a subsequent deposit needs only the plain deposit instruction
      await ctx.deposit(user, 1 * LAMPORTS_PER_SOL, userATA);

      // re-sending the onboarding instruction for an onboarded user fails: the ThirdPartyUser PDA exists
      await expectError(
        ctx.program.methods
          .thirdPartyAddUserToWhitelist(user.publicKey)
          .accountsPartial({ signer: custodian.publicKey })
          .signers([custodian])
          .rpc(),
        "already in use"
      );
      const stillOwned = await ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey));
      assert.strictEqual(stillOwned.agent.toString(), custodian.publicKey.toString());
    });

    it("The atomic onboarding-and-deposit reverts entirely when paused", async () => {
      await ctx.pause();

      await expectError(
        ctx.provider.sendAndConfirm(new Transaction().add(await onboardIx(), await depositIx(5 * LAMPORTS_PER_SOL)), [custodian, user]),
        "ContractPaused"
      );

      // the whole transaction reverted: no whitelisted-but-not-deposited residue
      await assertAccountClosed(ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey)), "ThirdPartyUser claim");
    });
  });

  describe("validator stake", () => {
    // the seeds the program used to hardcode; seed rotation is covered in stake-seeds.test.ts
    const seeds = { transientSeed: 0, ephemeralSeed: 0 };
    let transient: PublicKey;

    beforeEach(async () => {
      await ctx.whitelist(user.publicKey);
      await ctx.deposit(user, 10 * LAMPORTS_PER_SOL, userATA);
      transient = ctx.transientAt(0);
    });

    it("Non stake-manager trying to increase validator stake fails", async () => {
      // the stake_manager PDA derived from this user does not exist
      await expectError(ctx.increaseStake(1 * LAMPORTS_PER_SOL, seeds, user), "AccountNotInitialized");
    });

    it("Stake-manager increases validator stake", async () => {
      const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      assert.equal(await ctx.balance(transient), 0, "no transient stake before the increase");

      const amount = 3 * LAMPORTS_PER_SOL;
      const sig = await ctx.increaseStake(amount, seeds);
      await assertEvent(ctx.program, sig, "validatorStakeIncreased", { validator: ctx.voteAccount, amount: new BN(amount) });

      // the stake and the transient account's rent moved from the reserve to the transient
      assert.equal(await ctx.balance(transient), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre - amount - ctx.stakeRent);
    });

    it("Increases validator stake again in the same epoch", async () => {
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL, seeds);
      const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      const transientBalancePre = await ctx.balance(transient);

      const amount = 2 * LAMPORTS_PER_SOL;
      const sig = await ctx.increaseStake(amount, seeds);
      await assertEvent(ctx.program, sig, "validatorStakeIncreased", { validator: ctx.voteAccount, amount: new BN(amount) });

      // the ephemeral stake carried its own rent into the transient
      assert.equal(await ctx.balance(transient), transientBalancePre + amount + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre - amount - ctx.stakeRent);
    });

    it("Stake-manager increases validator stake whose stake is active", async () => {
      // the validator stake added with the pool is active from the next epoch
      await ctx.moveEpochForwardAndUpdatePool();

      const amount = 3 * LAMPORTS_PER_SOL;
      await ctx.increaseStake(amount, seeds);
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), amount + ctx.stakeRent);
    });

    it("Increasing validator stake fails once the validator stake is deactivating or inactive", async () => {
      await ctx.moveEpochForwardAndUpdatePool();
      // what the permissionless DeactivateDelinquent does to a validator delinquent for 5 epochs
      ctx.client.deactivateStake(ctx.validatorStakeAccount);
      const reserveBalancePre = await ctx.balance(ctx.pool.reserveStakeAccount);

      await expectError(ctx.increaseStake(3 * LAMPORTS_PER_SOL, seeds), "ValidatorStakeNotActive");
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), 0, "no transient stake was created");
      assert.equal(await ctx.balance(transient), 0, "no transient stake account was created");
      assert.equal(await ctx.balance(ctx.pool.reserveStakeAccount), reserveBalancePre, "the reserve is untouched");

      // with no transient that cannot merge, the next epoch's merge-mode update goes through
      await ctx.moveEpochForwardAndUpdatePool();
      assert.equal((await ctx.stakePool()).lastUpdateEpoch.toString(), ctx.epoch().toString());

      // the validator stake is now inactive, and increases on it are still rejected
      await expectError(ctx.increaseStake(3 * LAMPORTS_PER_SOL, seeds), "ValidatorStakeNotActive");
    });

    it("Increasing validator stake fails when another active stake account stands in for a deactivated validator stake", async () => {
      await ctx.moveEpochForwardAndUpdatePool();

      // a stake account of the user's own: stake-program owned, delegated to the same validator, not deactivating
      const substitute = Keypair.generate();
      await ctx.send(
        [
          ...StakeProgram.createAccount({
            fromPubkey: user.publicKey,
            stakePubkey: substitute.publicKey,
            authorized: new Authorized(user.publicKey, user.publicKey),
            lamports: 5 * LAMPORTS_PER_SOL,
          }).instructions,
          ...StakeProgram.delegate({ stakePubkey: substitute.publicKey, authorizedPubkey: user.publicKey, votePubkey: ctx.voteAccount }).instructions,
        ],
        [user, substitute]
      );
      ctx.client.deactivateStake(ctx.validatorStakeAccount);

      // it passes the Staker's check, and the Stake Pool rejects it: InvalidStakeAccountAddress (0xf)
      const { transientSeed, ephemeralSeed } = await ctx.resolveSeeds(seeds);
      await expectError(
        ctx.program.methods
          .increaseValidatorStake(new BN(LAMPORTS_PER_SOL), transientSeed, ephemeralSeed)
          .accounts({
            ...ctx.rebalanceAccounts(transientSeed, ephemeralSeed),
            validatorStakeAccount: substitute.publicKey,
          })
          .signers([ctx.stakeManager])
          .rpc(),
        0xf
      );
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), 0, "no transient stake was created");
    });

    it("Transitions all transient stake to active stake", async () => {
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL, seeds);
      await ctx.increaseStake(2 * LAMPORTS_PER_SOL, seeds);
      const transientBalancePre = await ctx.balance(transient);
      const stakeBalancePre = await ctx.balance(ctx.validatorStakeAccount);

      // the next epoch's maintenance merges the activated transient into the validator stake
      await ctx.moveEpochForwardAndUpdatePool();

      assert.equal(await ctx.balance(ctx.validatorStakeAccount), stakeBalancePre + transientBalancePre - ctx.stakeRent);
      assert.equal(await ctx.balance(transient), 0, "the transient stake account is gone");
    });

    it("Non stake-manager trying to decrease validator stake fails", async () => {
      await ctx.increaseStake(5 * LAMPORTS_PER_SOL, seeds);
      await ctx.moveEpochForwardAndUpdatePool();
      await expectError(ctx.decreaseStake(2 * LAMPORTS_PER_SOL, seeds, user), "AccountNotInitialized");
    });

    it("Decreases validator stake", async () => {
      await ctx.increaseStake(5 * LAMPORTS_PER_SOL, seeds);
      await ctx.moveEpochForwardAndUpdatePool();
      const stakeBalancePre = await ctx.balance(ctx.validatorStakeAccount);
      assert.equal(await ctx.balance(transient), 0);

      const amount = 2 * LAMPORTS_PER_SOL;
      const sig = await ctx.decreaseStake(amount, seeds);
      await assertEvent(ctx.program, sig, "validatorStakeDecreased", { validator: ctx.voteAccount, amount: new BN(amount) });

      // the stake left the validator and is deactivating in the transient, with its own rent
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), stakeBalancePre - amount);
      assert.equal(await ctx.balance(transient), amount + ctx.stakeRent);
    });

    it("Decreasing additional stake in the same epoch fails", async () => {
      await ctx.increaseStake(5 * LAMPORTS_PER_SOL, seeds);
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.decreaseStake(2 * LAMPORTS_PER_SOL, seeds);

      // the deactivating transient cannot be merged into until it has settled
      const { transientSeed, ephemeralSeed } = await ctx.resolveSeeds(seeds);
      await expectError(
        ctx.program.methods
          .decreaseValidatorStake(new BN(1 * LAMPORTS_PER_SOL), transientSeed, ephemeralSeed)
          .accounts(ctx.rebalanceAccounts(transientSeed, ephemeralSeed))
          .simulate(),
        "stake account with transient stake cannot be merged"
      );
    });

    it("Decreases the remaining validator stake in the next epoch", async () => {
      await ctx.increaseStake(5 * LAMPORTS_PER_SOL, seeds);
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.decreaseStake(2 * LAMPORTS_PER_SOL, seeds);
      // the deactivating transient settles into the reserve
      await ctx.moveEpochForwardAndUpdatePool();

      // decrease everything above the validator minimum of 1 SOL + rent
      const stakeBalancePre = await ctx.balance(ctx.validatorStakeAccount);
      const maxDecrease = stakeBalancePre - 1 * LAMPORTS_PER_SOL - ctx.stakeRent;
      const sig = await ctx.decreaseStake(maxDecrease, seeds);
      await assertEvent(ctx.program, sig, "validatorStakeDecreased", { validator: ctx.voteAccount, amount: new BN(maxDecrease) });

      assert.equal(await ctx.balance(transient), maxDecrease + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), stakeBalancePre - maxDecrease);
    });
  });
});
