/**
 * Validators in the pool: the staker PDA as the pool's staker authority, add_validator (with
 * zero and nonzero seeds, and the owner-donation window it opens), remove_validator and the
 * permissionless cleanup.
 */
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { assert } from "chai";
import {
  buildCleanupRemovedValidatorEntriesIx,
  buildUpdateStakePoolBalanceIx,
  buildWithdrawStakeIx,
  findValidatorStakeAccount,
  recordedTransientStakeSeed,
  STAKE_POOL_PROGRAM_ID,
  StakePoolFees,
} from "./helpers";
import { StakeStatus } from "./stake_pool/types";
import { TestContext, assertEvent, expectError } from "./litesvm";

describe("validators", () => {
  let ctx: TestContext;

  describe("staker authority", () => {
    it("Sets the staker PDA as the pool's staker authority", async () => {
      ctx = await TestContext.create({ pool: { programIsStaker: false } });
      assert.equal((await ctx.stakePool()).staker.toBase58(), ctx.poolStaker.publicKey.toBase58());

      await ctx.setPoolStaker(ctx.stakerAuthorityPda);
      assert.equal((await ctx.stakePool()).staker.toBase58(), ctx.stakerAuthorityPda.toBase58());
    });
  });

  describe("add_validator", () => {
    beforeEach(async () => {
      ctx = await TestContext.create({ pool: true });
    });

    it("Non-owner adding a validator fails", async () => {
      const user = ctx.createUser();
      await expectError(
        ctx.program.methods
          .addValidator(0)
          .accountsPartial({ owner: user.publicKey, ...ctx.addValidatorAccounts(0) })
          .signers([user])
          .rpc(),
        "NotAuthorized"
      );
    });

    it("Adds a validator to the pool", async () => {
      assert.equal((await ctx.validatorList()).validators.length, 0);

      const sig = await ctx.addValidator(0);
      await assertEvent(ctx.program, sig, "validatorAdded", { validator: ctx.voteAccount });

      const list = await ctx.validatorList();
      assert.equal(list.validators.length, 1);
      assert.equal(list.validators[0].vote_account_address.toBase58(), ctx.voteAccount.toBase58());
    });

    it("Adds a validator with a nonzero seed at the address SPL derives", async () => {
      // A validator added with a nonzero seed has its stake account at
      // find_program_address([vote, pool, u32_le(seed)]) in SPL; seed 0 omits the seed bytes.
      // Deriving it any other way makes UpdateValidatorListBalance skip the validator silently.
      const seed = 7;
      await ctx.addValidator(seed);

      const info = await ctx.validatorInfo();
      assert.equal(info.validator_seed_suffix, seed);
      assert.isAbove(await ctx.balance(ctx.validatorStakeAccount), 0);
      assert.equal(await ctx.balance(findValidatorStakeAccount(ctx.voteAccount, ctx.pool.stakePoolAccount, 0)), 0);
    });

    it("Derives the validator stake account with a 4-byte seed, and none for seed 0", () => {
      const vote = Keypair.generate().publicKey;
      const pool = Keypair.generate().publicKey;
      const u32le = (seed: number) => {
        const buffer = Buffer.alloc(4);
        buffer.writeUInt32LE(seed);
        return buffer;
      };
      const derive = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, STAKE_POOL_PROGRAM_ID)[0].toBase58();

      for (const seed of [1, 7, 0xffffffff]) {
        assert.equal(
          findValidatorStakeAccount(vote, pool, seed).toBase58(),
          derive([vote.toBuffer(), pool.toBuffer(), u32le(seed)]),
          `seed ${seed}`
        );
      }
      assert.equal(findValidatorStakeAccount(vote, pool).toBase58(), derive([vote.toBuffer(), pool.toBuffer()]));
      assert.equal(findValidatorStakeAccount(vote, pool, 0).toBase58(), derive([vote.toBuffer(), pool.toBuffer()]));
    });

    it("add_validator fails when the owner cannot fund the validator stake account", async () => {
      // the owner pays rent + minimum delegation for the new validator stake account, where the
      // minimum delegation is at least SPL's MINIMUM_ACTIVE_STAKE
      const MINIMUM_ACTIVE_STAKE = 1_000_000;
      const stakeMinDelegation = (await ctx.connection.getStakeMinimumDelegation()).value;
      const minLamportsRequired = Math.max(stakeMinDelegation, MINIMUM_ACTIVE_STAKE) + ctx.stakeRent;

      // leave the owner exactly one lamport short after the drain transaction's fee
      const txFee = 5000;
      const targetBalance = minLamportsRequired - 1;
      const drain = (await ctx.balance(ctx.owner.publicKey)) - targetBalance - txFee;
      await ctx.send([
        SystemProgram.transfer({ fromPubkey: ctx.owner.publicKey, toPubkey: Keypair.generate().publicKey, lamports: drain }),
      ]);
      assert.equal(await ctx.balance(ctx.owner.publicKey), targetBalance);

      await expectError(ctx.addValidator(0), "insufficient lamports");
    });
  });

  describe("remove_validator", () => {
    beforeEach(async () => {
      ctx = await TestContext.create({ validator: true });
    });

    it("Non-owner removing a validator fails", async () => {
      const user = ctx.createUser();
      await expectError(
        ctx.program.methods
          .removeValidator()
          .accountsPartial({ owner: user.publicKey, ...(await ctx.removeValidatorAccounts()) })
          .signers([user])
          .rpc(),
        "NotAuthorized"
      );
    });

    it("Removes a validator stake account from the pool", async () => {
      const sig = await ctx.removeValidator();
      await assertEvent(ctx.program, sig, "validatorRemoved", { stakeAccount: ctx.validatorStakeAccount });
      assert.equal((await ctx.validatorInfo()).status, StakeStatus.DeactivatingValidator);
    });

    it("Cleanup removed validator entries", async () => {
      await ctx.removeValidator();

      // the validator stake was activated and deactivated in the same epoch, so the list update
      // treats it as inactive right away and moves the entry to ReadyForRemoval
      await ctx.updatePool();
      assert.equal((await ctx.validatorInfo()).status, StakeStatus.ReadyForRemoval);

      // the entry can then be cleaned out of the list by anyone: the instruction has no signer
      await ctx.send([buildCleanupRemovedValidatorEntriesIx(ctx.pool)]);
      assert.equal((await ctx.validatorList()).validators.length, 0);
    });
  });

  describe("a validator added with a nonzero seed", () => {
    const VALIDATOR_SEED = 7;
    let user: Keypair;

    beforeEach(async () => {
      ctx = await TestContext.create({ validator: VALIDATOR_SEED });
      // a whitelisted user deposits 10 SOL so there is reserve to stake
      user = ctx.createUser(20);
      await ctx.whitelist(user.publicKey);
      await ctx.deposit(user, 10 * LAMPORTS_PER_SOL);
    });

    it("Increases the validator's stake", async () => {
      const sig = await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      await assertEvent(ctx.program, sig, "validatorStakeIncreased", { validator: ctx.voteAccount });
    });

    it("Updates the validator list and the pool for the validator", async () => {
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      const info = await ctx.validatorInfo();
      const transient = ctx.transientAt(recordedTransientStakeSeed(info));
      const transientBalance = await ctx.balance(transient);
      const stakeBalancePre = await ctx.balance(ctx.validatorStakeAccount);
      assert.isAbove(transientBalance, 0);

      // UpdateStakePoolBalance fails with StakeListOutOfDate if the list update skipped the validator
      await ctx.moveEpochForwardAndUpdatePool();

      const updated = await ctx.validatorInfo();
      assert.equal(Number(updated.last_update_epoch), ctx.epoch());
      assert.equal(await ctx.balance(transient), 0);
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), stakeBalancePre + transientBalance - ctx.stakeRent);
      assert.equal(Number(updated.active_stake_lamports), await ctx.balance(ctx.validatorStakeAccount));
    });

    it("Decreases the validator's stake", async () => {
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      await ctx.moveEpochForwardAndUpdatePool();
      const stakeBalancePre = await ctx.balance(ctx.validatorStakeAccount);
      const decrease = 2 * LAMPORTS_PER_SOL;

      const sig = await ctx.decreaseStake(decrease);
      await assertEvent(ctx.program, sig, "validatorStakeDecreased", { validator: ctx.voteAccount });
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), stakeBalancePre - decrease);
    });

    it("Removes the validator", async () => {
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.decreaseStake(2 * LAMPORTS_PER_SOL);
      await ctx.moveEpochForwardAndUpdatePool();

      const sig = await ctx.removeValidator();
      await assertEvent(ctx.program, sig, "validatorRemoved", { stakeAccount: ctx.validatorStakeAccount });
      assert.equal((await ctx.validatorInfo()).status, StakeStatus.DeactivatingValidator);
    });
  });

  /**
   * Validation of the claim that a whitelisted depositor can capture part of
   * the owner-funded validator stake that `add_validator` injects into the pool.
   *
   * `process_add_validator` transfers `rent + minimum_delegation` of the OWNER's own SOL into the
   * pool reserve and then CPIs into the canonical `AddValidatorToPool`, which splits those
   * lamports into the new validator stake account. The canonical instruction does not touch
   * `StakePool.total_lamports` (for the canonical flow the lamports were already pool-owned, so
   * there is nothing to account for) and it leaves `last_update_epoch` at the current epoch.
   *
   * The result is a window in which the pool controls more assets than `total_lamports` records,
   * while the deposit freshness check still passes. A deposit landing in that window mints TruSOL
   * at the pre-donation share price and, at the next `UpdateStakePoolBalance`, captures a
   * pro-rata slice of the owner's donation.
   *
   * The three scenarios below are identical except for WHEN the permissionless pool update
   * happens relative to the depositor's deposit (after it, before it, or bundled into the
   * add_validator transaction), so the differences isolate both the bug and the mitigation.
   * Every scenario runs on its own pool, inside the single epoch the VM starts in: `Initialize`
   * stamps `last_update_epoch`, and `AddValidatorToPool`, `DepositSol` and `WithdrawStake` all
   * reject a pool whose `last_update_epoch` is behind (`StakeListAndPoolOutOfDate`, 0x11), and a
   * boundary would absorb the donation and the staking rewards into `total_lamports`.
   *
   * The Staker's deposit CPIs `UpdateStakePoolBalance` right before `DepositSol`, so
   * the deposit itself reconciles the donation before it is priced: the deposit-first branch
   * now ends exactly like the control, and the window only exists for a deposit that bypasses
   * the Staker, which the pool's SOL deposit authority (the Staker's deposit PDA) rules out.
   *
   * Pool fees mirror the live TruSOL pool (EyKyx9LKz7Qbp6PSbBRoMdt8iNYp8PvFVupQTQRMY9AM):
   * 5% epoch fee, 0.1% stake withdrawal fee, 0% SOL deposit fee.
   */
  describe("owner-donation window", () => {
    const PRODUCTION_FEES: StakePoolFees = {
      epochFee: { numerator: 5, denominator: 100 },
      withdrawalFee: { numerator: 1, denominator: 1000 },
      depositFee: { numerator: 0, denominator: 100 },
    };
    const INCUMBENT_DEPOSIT = 24 * LAMPORTS_PER_SOL;
    const DEPOSITOR_CAPITAL = 10 * LAMPORTS_PER_SOL;

    /**
     * - update-first:   control, pool is reconciled before the depositor deposits
     * - deposit-first:  the depositor deposits before any separate pool update
     * - atomic-add:     proposed mitigation, add_validator and UpdateStakePoolBalance
     *                   are submitted as two instructions in ONE transaction
     */
    type Mode = "update-first" | "deposit-first" | "atomic-add";

    type ScenarioResult = {
      name: string;
      donation: number;
      recordedLamportsBeforeAdd: number;
      recordedLamportsAfterAdd: number;
      depositorTokens: number;
      depositorMintPrice: number;
      depositorRealized: number;
      depositorPnl: number;
      incumbentTokens: number;
      incumbentClaim: number;
      managerFeeTokens: number;
      finalSharePrice: number;
    };

    const sol = (lamports: number) => (lamports / LAMPORTS_PER_SOL).toFixed(9);

    /**
     * Exits the whole TruSOL position through the canonical, permissionless WithdrawStake
     * instruction, splitting out of the reserve into a stake account the user controls. Returns
     * the lamports actually received.
     *
     * Splitting from the reserve is only legal while no validator holds withdrawable stake:
     * `process_withdraw_stake` rejects the reserve when any validator's `active_stake_lamports`
     * exceeds `required_lamports + lamports_per_pool_token`. That holds here because the pool's
     * single validator was just added and sits exactly at `required_lamports`, and it is also why
     * the reserve is the only viable source: the validator holds ~1 SOL while the exit is ~10 SOL.
     * Compare withdrawals.test.ts, which stakes to the validator first and asserts the reserve is refused.
     */
    async function withdrawAllStake(c: TestContext, user: Keypair, userATA: PublicKey, tokens: number): Promise<number> {
      const destination = await c.createStakeAccount(user);
      await c.send([buildWithdrawStakeIx(c.pool, c.pool.reserveStakeAccount, destination, user.publicKey, userATA, tokens)], [user]);
      // the destination stake account holds the rent the user pre-funded plus the stake split out of the pool
      return (await c.balance(destination)) - c.stakeRent;
    }

    /** Runs the full lifecycle on a fresh pool; only `mode` differs between the branches. */
    async function runScenario(name: string, mode: Mode): Promise<ScenarioResult> {
      const c = await TestContext.create({ pool: { fees: PRODUCTION_FEES } });
      const incumbent = c.createUser();
      const depositor = c.createUser();
      await c.whitelist(incumbent.publicKey);
      await c.whitelist(depositor.publicKey);
      const epochAtStart = c.epoch();

      // ---- an incumbent TruSOL holder establishes the pre-existing supply ----
      const incumbentATA = await c.createPoolTokenAccount(incumbent.publicKey, incumbent);
      const depositorATA = await c.createPoolTokenAccount(depositor.publicKey, depositor);
      await c.deposit(incumbent, INCUMBENT_DEPOSIT, incumbentATA);
      const incumbentTokens = await c.tokenBalance(incumbentATA);

      const poolBeforeAdd = await c.stakePool();
      const recordedLamportsBeforeAdd = Number(poolBeforeAdd.totalLamports);

      // the pool's recorded assets are exact and fresh at this point
      assert.equal(recordedLamportsBeforeAdd, INCUMBENT_DEPOSIT);
      assert.equal(Number(poolBeforeAdd.lastUpdateEpoch), epochAtStart);

      // ---- the owner adds a validator, funding it out of their own pocket ----
      const addValidatorIx = await c.program.methods.addValidator(0).accounts(c.addValidatorAccounts(0)).instruction();
      // the mitigation: reconcile the pool in the SAME transaction as the add, so no other
      // transaction can ever observe the under-reported state
      const addTx = new Transaction().add(addValidatorIx);
      if (mode === "atomic-add") addTx.add(buildUpdateStakePoolBalanceIx(c.pool));

      const ownerBalanceBeforeAdd = await c.balance(c.owner.publicKey);
      await c.provider.sendAndConfirm(addTx, [c.owner.payer]);
      const ownerBalanceAfterAdd = await c.balance(c.owner.publicKey);

      // the owner's own SOL is now sitting in a pool-controlled stake account
      const donation = await c.balance(c.validatorStakeAccount);
      assert.isAbove(ownerBalanceBeforeAdd - ownerBalanceAfterAdd, donation - 1);

      const list = await c.validatorList();
      assert.equal(list.validators.length, 1);
      assert.equal(Number(list.validators[0].active_stake_lamports), donation, "the whole owner donation is recorded as validator active stake");

      const poolAfterAdd = await c.stakePool();
      const recordedLamportsAfterAdd = Number(poolAfterAdd.totalLamports);
      if (mode === "atomic-add") {
        // MITIGATED: the donation is already reflected, so there is no window at all
        assert.equal(recordedLamportsAfterAdd, recordedLamportsBeforeAdd + donation, "the bundled update reconciles the owner donation atomically");
      } else {
        // THE BUG: pool assets grew by the donation, recorded assets did not, and the pool still
        // looks "fresh" so deposits are still accepted
        assert.equal(recordedLamportsAfterAdd, recordedLamportsBeforeAdd, "total_lamports does not account for the owner donation");
      }
      assert.equal(Number(poolAfterAdd.lastUpdateEpoch), epochAtStart, "the pool still passes the deposit freshness check");

      const updatePool = () => c.send([buildUpdateStakePoolBalanceIx(c.pool)]);
      const deposit = () => c.deposit(depositor, DEPOSITOR_CAPITAL, depositorATA);

      // ---- the only difference between the branches ----
      if (mode === "update-first") {
        await updatePool();
        await deposit();
      } else if (mode === "deposit-first") {
        await deposit();
        await updatePool();
      } else {
        // atomic-add: the pool is already reconciled, nothing left to race
        await deposit();
      }

      const depositorTokens = await c.tokenBalance(depositorATA);

      // ---- the depositor exits for real, via permissionless WithdrawStake ----
      const depositorRealized = await withdrawAllStake(c, depositor, depositorATA, depositorTokens);

      const poolFinal = await c.stakePool();
      const finalSharePrice = Number(poolFinal.totalLamports) / Number(poolFinal.poolTokenSupply);
      const managerFeeTokens = await c.tokenBalance(c.pool.feesTokenAccount);
      const incumbentClaim = Math.floor(incumbentTokens * finalSharePrice);
      assert.equal(c.epoch(), epochAtStart, "scenario must run inside a single epoch to be a valid comparison");

      return {
        name,
        donation,
        recordedLamportsBeforeAdd,
        recordedLamportsAfterAdd,
        depositorTokens,
        depositorMintPrice: DEPOSITOR_CAPITAL / depositorTokens,
        depositorRealized,
        depositorPnl: depositorRealized - DEPOSITOR_CAPITAL,
        incumbentTokens,
        incumbentClaim,
        managerFeeTokens,
        finalSharePrice,
      };
    }

    it("prices a deposit in the post-add window at the true price, as the deposit refreshes the pool balance first", async () => {
      const control = await runScenario("update-first (control)", "update-first");
      const depositFirst = await runScenario("deposit-first", "deposit-first");
      const atomic = await runScenario("atomic add+update", "atomic-add");

      const pnlDifference = depositFirst.depositorPnl - control.depositorPnl;
      const incumbentLoss = control.incumbentClaim - depositFirst.incumbentClaim;

      const col = (s: string) => s.padStart(15);
      console.log(`
=========================================================================================
 owner donation per add_validator .......... ${sol(depositFirst.donation)} SOL
 recorded total_lamports before add ........ ${sol(depositFirst.recordedLamportsBeforeAdd)} SOL
 recorded total_lamports after add ......... ${sol(depositFirst.recordedLamportsAfterAdd)} SOL  (unchanged)
 depositor capital ......................... ${sol(DEPOSITOR_CAPITAL)} SOL
-----------------------------------------------------------------------------------------
                                 control     deposit-first         atomic add+update
                            (update first)   (deposit first)      (mitigation)
 TruSOL minted ......... ${col(control.depositorTokens.toString())}  ${col(depositFirst.depositorTokens.toString())}  ${col(atomic.depositorTokens.toString())}
 implied mint price .... ${col(control.depositorMintPrice.toFixed(9))}  ${col(depositFirst.depositorMintPrice.toFixed(9))}  ${col(atomic.depositorMintPrice.toFixed(9))}
 SOL realized on exit .. ${col(sol(control.depositorRealized))}  ${col(sol(depositFirst.depositorRealized))}  ${col(sol(atomic.depositorRealized))}
 depositor PnL ......... ${col(sol(control.depositorPnl))}  ${col(sol(depositFirst.depositorPnl))}  ${col(sol(atomic.depositorPnl))}
 incumbent claim ....... ${col(sol(control.incumbentClaim))}  ${col(sol(depositFirst.incumbentClaim))}  ${col(sol(atomic.incumbentClaim))}
 manager fee TruSOL .... ${col(control.managerFeeTokens.toString())}  ${col(depositFirst.managerFeeTokens.toString())}  ${col(atomic.managerFeeTokens.toString())}
-----------------------------------------------------------------------------------------
 depositor PnL difference (deposit-first vs control) ... ${sol(pnlDifference)} SOL
 incumbent claim loss .................................. ${sol(incumbentLoss)} SOL
 share of donation diverted ............................ ${((incumbentLoss / depositFirst.donation) * 100).toFixed(2)}%
 residual advantage under atomic mitigation ............ ${sol(atomic.depositorPnl - control.depositorPnl)} SOL
=========================================================================================`);

      // the donation is exactly rent + minimum delegation, funded by the owner
      assert.equal(depositFirst.donation, control.donation);

      // the deposit refreshes the pool balance before DepositSol prices it, so the
      // deposit-first branch mints, exits and leaves the incumbent exactly as the control does
      assert.equal(depositFirst.depositorTokens, control.depositorTokens, "the deposit in the post-add window mints at the true price");
      assert.equal(depositFirst.depositorPnl, control.depositorPnl, "no advantage for a deposit in the post-add window");
      assert.equal(depositFirst.incumbentClaim, control.incumbentClaim, "the incumbent keeps the whole donation");
      assert.isBelow(depositFirst.depositorRealized, DEPOSITOR_CAPITAL, "the depositor only loses the withdrawal fee");

      // ---- the mitigation leaves no window at all ----
      assert.equal(atomic.depositorTokens, control.depositorTokens, "bundling the update makes the immediate depositor mint at the true price");
      assert.equal(atomic.depositorPnl, control.depositorPnl, "no residual advantage remains for a depositor in the next block");
      assert.equal(atomic.incumbentClaim, control.incumbentClaim, "incumbents keep the whole donation under the atomic mitigation");
    });
  });
});
