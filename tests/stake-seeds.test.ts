/**
 * The ephemeral and transient stake seeds of the validator-specific instructions
 * (deposit_to_specific_validator, increase_validator_stake, decrease_validator_stake), which the
 * program takes from the caller instead of hardcoding to 0: the two seed-poisoning attacks that
 * led to it, and the rules SPL enforces on the seeds.
 */
import { BN } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, StakeProgram, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { assert } from "chai";
import {
  buildCleanupRemovedValidatorEntriesIx,
  buildUpdateStakePoolBalanceIx,
  buildUpdateValidatorListBalanceIx,
  depositToValidatorSeed,
  findValidatorStakeAccount,
  hasTransientStake,
  randomStakeSeed,
  recordedTransientStakeSeed,
  recordedValidatorSeed,
  simulateExpectingLog,
  transientStakeSeedFor,
} from "./helpers";
import { DEFAULT_EPOCH_REWARD_BPS, TestContext, assertEvent, expectError } from "./litesvm";
import { StakeStatus } from "./stake_pool/types";

describe("stake seeds", () => {
  let ctx: TestContext;
  let user: Keypair;
  let userATA: PublicKey;
  let attacker: Keypair;

  // Transaction builders with a fresh random ephemeral seed unless one is given, so only the seeds
  // under test decide whether SPL accepts the instruction.
  const increaseTx = async (amount: number, transientSeed: number | BN, ephemeralSeed?: number | BN) => {
    const seeds = await ctx.resolveSeeds({ transientSeed, ephemeralSeed });
    return ctx.program.methods
      .increaseValidatorStake(new BN(amount), seeds.transientSeed, seeds.ephemeralSeed)
      .accounts(ctx.rebalanceAccounts(seeds.transientSeed, seeds.ephemeralSeed))
      .transaction();
  };
  const decreaseTx = async (amount: number, transientSeed: number | BN, ephemeralSeed?: number | BN) => {
    const seeds = await ctx.resolveSeeds({ transientSeed, ephemeralSeed });
    return ctx.program.methods
      .decreaseValidatorStake(new BN(amount), seeds.transientSeed, seeds.ephemeralSeed)
      .accounts(ctx.rebalanceAccounts(seeds.transientSeed, seeds.ephemeralSeed))
      .transaction();
  };
  const depositTx = async (amount: number, transientSeed: number | BN, ephemeralSeed?: number | BN) => {
    const seeds = await ctx.resolveSeeds({ transientSeed, ephemeralSeed });
    return ctx.program.methods
      .depositToSpecificValidator(new BN(amount), seeds.transientSeed, seeds.ephemeralSeed)
      .accounts(ctx.depositToValidatorAccounts(user.publicKey, userATA, seeds.transientSeed, seeds.ephemeralSeed))
      .transaction();
  };

  beforeEach(async () => {
    ctx = await TestContext.create({ validator: true });
    // a whitelisted user funds the reserve with a plain deposit
    user = ctx.createUser(20);
    userATA = await ctx.createPoolTokenAccount(user.publicKey, user);
    await ctx.whitelist(user.publicKey);
    await ctx.deposit(user, 10 * LAMPORTS_PER_SOL, userATA);
    attacker = ctx.createUser(20);
  });

  /**
   * Hardcoded ephemeral stake seed.
   *
   * The validator-specific paths used to hardcode the SPL Stake Pool ephemeral stake seed to 0.
   * That ephemeral PDA is pool-global and SPL creates it with Allocate+Assign, which tolerate a
   * pre-funded address, so anyone can occupy the one address a hardcoded seed points at:
   *
   *   - With the Core BPF stake program (mainnet since 2025, and what LiteSVM runs) pre-funding the
   *     address is enough on its own to block the increase paths. SPL splits the reserve into the
   *     ephemeral, delegates it and then splits it into the transient. The pre-funded lamports stay
   *     behind, so that last split is partial, and the BPF stake program only allows a partial split
   *     into a destination that already holds its own rent exemption ("free source lamports are
   *     never split"). Every increase / deposit_to_specific_validator with that seed fails with
   *     "insufficient funds for instruction" and nothing moves, so the poison persists.
   *     decrease_validator_stake is different: it moves the ephemeral's whole balance into the
   *     transient, which the BPF stake program allows, so a pre-funded ephemeral is consumed (the
   *     attacker's lamports end up in the pool) and that path is not blocked.
   *   - The builtin stake program (Agave <= 2.0, which the old local validator ran) accepted the
   *     partial split, so one legitimate increase went through and left a stake-owned residual
   *     behind; every later Allocate of the address, on any path, then failed "already in use".
   *
   * The fix makes the ephemeral seed a required `ephemeral_seed: u64`, so callers pass a fresh
   * (e.g. random) seed on every call instead of a hardcoded 0, and the stake manager routes around
   * a poisoned address by choosing a different seed (no redeploy).
   */
  describe("ephemeral seed poisoning is mitigated by seed rotation", () => {
    // the seeds the program used to hardcode; an attacker can still occupy the one ephemeral address
    const transientSeed = 0;
    const poisonSeed = 0;
    const INSUFFICIENT_FUNDS = "insufficient funds for instruction";
    let ephemeralPoison: PublicKey;
    let prefund: number;

    beforeEach(async () => {
      ephemeralPoison = ctx.ephemeralAt(poisonSeed);
      prefund = ctx.stakeRent + (await ctx.connection.getStakeMinimumDelegation()).value;
      // the permissionless pre-fund of the poison seed's ephemeral PDA
      assert.isNull(await ctx.connection.getAccountInfo(ephemeralPoison));
      await ctx.send([SystemProgram.transfer({ fromPubkey: attacker.publicKey, toPubkey: ephemeralPoison, lamports: prefund })], [attacker]);
    });

    // The poisoned address: a plain system account holding the attacker's lamports. SPL's
    // Allocate+Assign accept it on every call, the stake program's partial split then rejects the
    // call, so the account is never consumed and never cleaned.
    const assertPoisoned = async (label: string) => {
      const info = await ctx.connection.getAccountInfo(ephemeralPoison);
      assert.ok(info, `${label}: the pre-funded ephemeral PDA must persist`);
      assert.isTrue(info.owner.equals(SystemProgram.programId), `${label}: still a system account`);
      assert.equal(info.data.length, 0, `${label}: still holds no data`);
      assert.equal(info.lamports, prefund, `${label}: still holds the attacker's lamports`);
    };

    it("increase_validator_stake: a poisoned seed is blocked, a fresh seed routes around it", async () => {
      // the seed is dead: SPL splits the reserve into the pre-funded ephemeral, delegates it, and the
      // stake program refuses to split it into the transient while the pre-funded lamports stay behind
      await simulateExpectingLog(
        ctx.connection,
        await increaseTx(2 * LAMPORTS_PER_SOL, transientSeed, poisonSeed),
        ctx.owner.payer,
        [ctx.stakeManager],
        INSUFFICIENT_FUNDS,
        "increase with the poisoned ephemeral seed"
      );
      await assertPoisoned("after the blocked increase");

      // THE FIX: a fresh seed routes around the poison, no redeploy needed
      const { ephemeralSeed } = await ctx.resolveSeeds({ transientSeed });
      const sig = await ctx.increaseStake(1 * LAMPORTS_PER_SOL, { transientSeed, ephemeralSeed });
      await assertEvent(ctx.program, sig, "validatorStakeIncreased", { validator: ctx.voteAccount });

      // the fresh ephemeral was consumed cleanly (fully split into the transient), not left poisoned
      assert.isNull(await ctx.connection.getAccountInfo(ctx.ephemeralAt(ephemeralSeed)), "fresh ephemeral should be drained after a normal increase");
      // we routed around the poison, we did not clean it
      await assertPoisoned("after the route-around");
    });

    it("deposit_to_specific_validator: a poisoned seed is blocked, a fresh seed routes around it", async () => {
      // reusing the poisoned seed: the stake program rejects the split out of the pre-funded
      // ephemeral, so the whole transaction (including DepositSol) is rolled back
      await simulateExpectingLog(
        ctx.connection,
        await depositTx(2 * LAMPORTS_PER_SOL, transientSeed, poisonSeed),
        user,
        [],
        INSUFFICIENT_FUNDS,
        "deposit reusing the poisoned ephemeral seed"
      );
      await assertPoisoned("after the blocked deposit");

      const { ephemeralSeed } = await ctx.resolveSeeds({ transientSeed });
      const sig = await ctx.depositToValidator(user, 2 * LAMPORTS_PER_SOL, { transientSeed, ephemeralSeed }, userATA);
      await assertEvent(ctx.program, sig, "depositedToSpecificValidator", { validator: ctx.voteAccount });
      await assertPoisoned("after the route-around");
    });

    it("decrease_validator_stake: a pre-funded seed is consumed rather than blocked, and a fresh seed works too", async () => {
      // activate some stake to decrease from; the poison survives epoch maintenance (the ephemeral is never swept)
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL, { transientSeed });
      await ctx.moveEpochForwardAndUpdatePool();
      await assertPoisoned("after epoch maintenance");
      const transient = ctx.transientAt(transientSeed);
      const decreaseAmount = 1 * LAMPORTS_PER_SOL;

      // Decrease splits the validator stake into the ephemeral and then moves the ephemeral's WHOLE
      // balance into the transient. That is a full split, which the stake program allows, so the
      // pre-funded seed goes through: the attacker's lamports are swept into the pool's transient
      // stake and the address is free again.
      const sig0 = await ctx.decreaseStake(decreaseAmount, { transientSeed, ephemeralSeed: poisonSeed });
      await assertEvent(ctx.program, sig0, "validatorStakeDecreased");
      assert.isNull(await ctx.connection.getAccountInfo(ephemeralPoison), "the pre-funded ephemeral is consumed by a decrease");
      assert.equal(await ctx.balance(transient), decreaseAmount + prefund, "the transient holds the decrease plus the attacker's pre-fund (which covered its rent)");

      // let that transient finish deactivating: the stake program refuses to merge into a stake that
      // is still deactivating (MergeTransientStake), so a second decrease has to wait for the next epoch
      await ctx.moveEpochForwardAndUpdatePool();

      // and the regular path, a fresh seed, works as well
      const { ephemeralSeed } = await ctx.resolveSeeds({ transientSeed });
      const sig = await ctx.decreaseStake(decreaseAmount, { transientSeed, ephemeralSeed });
      await assertEvent(ctx.program, sig, "validatorStakeDecreased", { validator: ctx.voteAccount });
      assert.isNull(await ctx.connection.getAccountInfo(ctx.ephemeralAt(ephemeralSeed)), "fresh ephemeral should be drained after a normal decrease");
    });
  });

  /**
   * Hardcoded transient stake seed.
   *
   * The validator-specific paths used to pass transient stake seed 0 to SPL Stake Pool's
   * additional-stake instructions. The transient PDA is per-validator ("transient", vote, pool,
   * seed) and SPL creates it with System Allocate + Assign whenever the validator list says no
   * transient stake is in flight. Allocate rejects an address that already has data or a
   * non-system owner.
   *
   * Epoch maintenance (UpdateValidatorListBalance, no_merge = false) merges a matured transient
   * into the validator stake account. That leaves the PDA stake-owned with 0 lamports, which the
   * runtime only discards at the end of the transaction. Anyone can append a transfer of the
   * stake-account rent to that same permissionless transaction, after which the PDA survives. The
   * list then records no transient (and maintenance never touches the address again), so every
   * later seed-0 Allocate fails with "already in use": the three instructions were dead for that
   * validator until a program upgrade.
   *
   * The fix takes `transient_seed: u64` from the caller, exactly like `ephemeral_seed`. SPL
   * enforces the rule: while transient stake is in flight the seed must be the one recorded in the
   * validator list, otherwise any seed never used for this validator works. Clients pick that
   * fresh seed at random (`transientStakeSeedFor` in helpers.ts), as they already do for the
   * ephemeral seed, so a refilled address is simply left behind and nobody can line up the next
   * one in advance.
   */
  describe("transient seed poisoning is mitigated by seed rotation", () => {
    const ALREADY_IN_USE = "already in use"; // System Allocate on the refilled transient PDA
    const wrongSeedLog = (recorded: number | BN) =>
      `Transient stake already exists with seed ${new BN(recorded).toString()}, you must use that one`;

    // The poisoning trigger. Once the transient at `seed` has matured, ONE permissionless
    // transaction signed only by the attacker merges it (UpdateValidatorListBalance, no_merge =
    // false) and refills the emptied PDA with the stake-account rent before the runtime discards it.
    async function mergeAndRefillTransient(seed: number | BN): Promise<PublicKey> {
      const transient = ctx.transientAt(seed);
      const tx = new Transaction().add(
        buildUpdateValidatorListBalanceIx(
          ctx.voteAccount,
          ctx.pool.stakePoolAccount,
          ctx.pool.withdrawAuthorityAccount,
          ctx.pool.validatorListAccount,
          ctx.pool.reserveStakeAccount,
          seed
        ),
        SystemProgram.transfer({ fromPubkey: attacker.publicKey, toPubkey: transient, lamports: ctx.stakeRent })
      );
      await sendAndConfirmTransaction(ctx.connection, tx, [attacker], { commitment: "confirmed", preflightCommitment: "confirmed" });

      // the list no longer references any transient, but the stake-owned account survived
      const info = await ctx.validatorInfo();
      assert.isFalse(hasTransientStake(info), "the merge must zero the recorded transient stake");
      assert.equal(recordedTransientStakeSeed(info).toString(), new BN(seed).toString(), "a merge does not bump the recorded transient seed");
      const refilled = await ctx.connection.getAccountInfo(transient);
      assert.ok(refilled, "the refilled transient PDA must survive the merge transaction");
      assert.isTrue(refilled.owner.equals(StakeProgram.programId), "still owned by the stake program");
      // The builtin stake program (Agave <= 2.0, which the old local validator ran) left the drained
      // source as a 200-byte Uninitialized account; the Core BPF stake program (mainnet and LiteSVM)
      // resizes it to 0 bytes. Either way it stays owned by the stake program, which is what makes
      // System Allocate reject the address.
      assert.include([0, StakeProgram.space], refilled.data.length, "a stake-owned residual survives");
      assert.equal(refilled.lamports, ctx.stakeRent);
      return transient;
    }

    // The bot's second maintenance instruction. After the attacker's UpdateValidatorListBalance the
    // pool itself must still be marked current for this epoch before SPL accepts any increase or
    // decrease, so the attack does not get in the way of regular maintenance.
    const updatePoolBalance = () => ctx.send([buildUpdateStakePoolBalanceIx(ctx.pool)]);

    // A legitimate increase at `seed`, matured and then merged-and-refilled by the attacker. Returns
    // the poisoned address and the validator stake as it was just before the merge, after the epoch
    // boundary (which pays rewards to effective stake) so that the merge is the only thing moving it.
    async function poisonTransient(seed: number | BN, amount: number): Promise<{ poisoned: PublicKey; validatorStakeBeforeMerge: number }> {
      await ctx.increaseStake(amount, { transientSeed: seed });
      const info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), new BN(seed).toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      ctx.moveEpochForward();
      const validatorStakeBeforeMerge = await ctx.balance(ctx.validatorStakeAccount);
      const poisoned = await mergeAndRefillTransient(seed);
      await updatePoolBalance();
      return { poisoned, validatorStakeBeforeMerge };
    }

    // Seed 0 (the seed the program used to hardcode) poisoned with 2 SOL: the state most scenarios
    // below start from.
    const poisonSeed0 = () => poisonTransient(0, 2 * LAMPORTS_PER_SOL);

    it("increase_validator_stake: a refilled seed-0 transient blocks seed 0, the stake manager routes around it with a fresh seed", async () => {
      const { poisoned: transient0, validatorStakeBeforeMerge } = await poisonSeed0();
      assert.equal(
        await ctx.balance(ctx.validatorStakeAccount),
        validatorStakeBeforeMerge + 2 * LAMPORTS_PER_SOL,
        "the merge itself is legitimate: the stake landed on the validator"
      );

      // seed 0 is dead for good: SPL has to Allocate the refilled PDA
      await simulateExpectingLog(ctx.connection, await increaseTx(1 * LAMPORTS_PER_SOL, 0), ctx.owner.payer, [ctx.stakeManager], ALREADY_IN_USE, "increase with the refilled seed 0");

      // THE FIX: the stake manager picks a fresh seed and the increase succeeds, no upgrade needed
      let info = await ctx.validatorInfo();
      const freshSeed = transientStakeSeedFor(info);
      assert.isFalse(freshSeed.isZero(), "a fresh seed never repeats the merged one");
      const amount = 1 * LAMPORTS_PER_SOL;
      const sig = await ctx.increaseStake(amount, { transientSeed: freshSeed });
      await assertEvent(ctx.program, sig, "validatorStakeIncreased", { validator: ctx.voteAccount, amount: new BN(amount) });

      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), freshSeed.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.transientAt(freshSeed)), amount + ctx.stakeRent);

      // the poisoned address was routed around, not cleaned
      const stillThere = await ctx.connection.getAccountInfo(transient0);
      assert.ok(stillThere && stillThere.owner.equals(StakeProgram.programId));
    });

    it("deposit_to_specific_validator: a refilled transient blocks the recorded seed, a fresh seed routes around it", async () => {
      const { poisoned } = await poisonSeed0();
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());

      const amount = 1 * LAMPORTS_PER_SOL;
      await simulateExpectingLog(ctx.connection, await depositTx(amount, recorded), user, [], ALREADY_IN_USE, "deposit with the refilled recorded seed");

      // the fix: a fresh seed, the user's funds move and receipts are minted
      const fresh = transientStakeSeedFor(await ctx.validatorInfo());
      assert.isFalse(fresh.eq(recorded), "a fresh seed never repeats the merged one");
      const userBalancePre = await ctx.balance(user.publicKey);
      const sig = await ctx.depositToValidator(user, amount, { transientSeed: fresh }, userATA);
      await assertEvent(ctx.program, sig, "depositedToSpecificValidator", { validator: ctx.voteAccount, amount: new BN(amount) });

      const info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), fresh.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(user.publicKey), userBalancePre - amount - ctx.stakeRent);

      const stillThere = await ctx.connection.getAccountInfo(poisoned);
      assert.ok(stillThere && stillThere.owner.equals(StakeProgram.programId));
    });

    it("decrease_validator_stake: a refilled transient blocks the recorded seed, a fresh seed routes around it", async () => {
      // the poisoned seed is a rotated one here, not 0: the fix routes around any poisoned seed
      const rotated = transientStakeSeedFor(await ctx.validatorInfo());
      assert.isFalse(rotated.isZero());
      const { poisoned } = await poisonTransient(rotated, 2 * LAMPORTS_PER_SOL);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());
      assert.equal(recorded.toString(), rotated.toString());

      const amount = 1 * LAMPORTS_PER_SOL;
      await simulateExpectingLog(ctx.connection, await decreaseTx(amount, recorded), ctx.owner.payer, [ctx.stakeManager], ALREADY_IN_USE, "decrease with the refilled recorded seed");

      // the fix: a fresh seed
      const fresh = transientStakeSeedFor(await ctx.validatorInfo());
      assert.isFalse(fresh.eq(recorded), "a fresh seed never repeats the merged one");
      const validatorStakePre = await ctx.balance(ctx.validatorStakeAccount);
      const sig = await ctx.decreaseStake(amount, { transientSeed: fresh });
      await assertEvent(ctx.program, sig, "validatorStakeDecreased", { validator: ctx.voteAccount, amount: new BN(amount) });

      const info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), fresh.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.transientAt(fresh)), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), validatorStakePre - amount);

      // while that deactivating transient is in flight, any other seed is rejected before any merge
      await simulateExpectingLog(ctx.connection, await decreaseTx(amount, fresh.xor(new BN(1))), ctx.owner.payer, [ctx.stakeManager], wrongSeedLog(fresh), "decrease with a seed other than the recorded one");

      const stillThere = await ctx.connection.getAccountInfo(poisoned);
      assert.ok(stillThere && stillThere.owner.equals(StakeProgram.programId));
    });

    it("poisoned seeds pile up while maintenance keeps merging the rotated transients, and remove_validator takes the recorded one", async () => {
      // seed 0 is poisoned, the stake manager rotates to a fresh seed, and the attacker poisons that one too
      const { poisoned: poisoned0 } = await poisonSeed0();
      const seed1 = transientStakeSeedFor(await ctx.validatorInfo());
      const { poisoned: poisoned1, validatorStakeBeforeMerge } = await poisonTransient(seed1, 1 * LAMPORTS_PER_SOL);
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), validatorStakeBeforeMerge + 1 * LAMPORTS_PER_SOL, "the rotated increase landed on the validator");
      assert.isFalse(poisoned1.equals(poisoned0));

      // both poisoned addresses are dead, and they coexist
      await simulateExpectingLog(ctx.connection, await increaseTx(1 * LAMPORTS_PER_SOL, 0), ctx.owner.payer, [ctx.stakeManager], ALREADY_IN_USE, "increase with the refilled seed 0");
      await simulateExpectingLog(ctx.connection, await increaseTx(1 * LAMPORTS_PER_SOL, seed1), ctx.owner.payer, [ctx.stakeManager], ALREADY_IN_USE, "increase with the refilled rotated seed");
      for (const poisoned of [poisoned0, poisoned1]) {
        const account = await ctx.connection.getAccountInfo(poisoned);
        assert.ok(account && account.owner.equals(StakeProgram.programId), "the poisoned transients stay behind");
      }

      // rotating again keeps the validator serviceable, and the next epoch's regular maintenance
      // merges the new transient the normal way: nothing left at its address, the pool current
      const seed2 = transientStakeSeedFor(await ctx.validatorInfo());
      assert.isFalse(seed2.eq(seed1) || seed2.isZero());
      const amount = 1 * LAMPORTS_PER_SOL;
      await ctx.increaseStake(amount, { transientSeed: seed2 });
      ctx.moveEpochForward();
      const validatorStakePre = await ctx.balance(ctx.validatorStakeAccount);
      await ctx.updatePool();
      let info = await ctx.validatorInfo();
      assert.isFalse(hasTransientStake(info));
      assert.equal(recordedTransientStakeSeed(info).toString(), seed2.toString());
      assert.equal(Number(info.last_update_epoch), ctx.epoch());
      assert.isNull(await ctx.connection.getAccountInfo(ctx.transientAt(seed2)), "an un-refilled merge leaves nothing behind");
      assert.equal(await ctx.balance(ctx.validatorStakeAccount), validatorStakePre + amount);
      assert.equal(Number(info.active_stake_lamports), await ctx.balance(ctx.validatorStakeAccount));

      // with a deactivating transient in flight at yet another seed, remove_validator must be given
      // that one: the poisoned seed-0 account is a real stake-owned account, and still not the one
      // the list records
      const seed3 = transientStakeSeedFor(info);
      await ctx.decreaseStake(1 * LAMPORTS_PER_SOL, { transientSeed: seed3 });
      info = await ctx.validatorInfo();
      assert.isTrue(hasTransientStake(info));
      assert.equal(recordedTransientStakeSeed(info).toString(), seed3.toString());
      const removeTx = async (transientSeed: number | BN) =>
        ctx.program.methods.removeValidator().accounts(await ctx.removeValidatorAccounts(transientSeed)).transaction();
      await simulateExpectingLog(
        ctx.connection,
        await removeTx(0),
        ctx.owner.payer,
        [],
        "Stake account address not properly derived from the validator address",
        "remove_validator with the poisoned seed-0 transient"
      );
      const sig = await ctx.removeValidator(seed3);
      await assertEvent(ctx.program, sig, "validatorRemoved", { stakeAccount: ctx.validatorStakeAccount });
      assert.equal((await ctx.validatorInfo()).status, StakeStatus.DeactivatingAll);

      // the next epoch's maintenance merges the deactivated validator stake and its transient back
      // into the reserve, with the poisoned accounts still around, and the entry can be cleaned up
      const validatorStake = await ctx.balance(ctx.validatorStakeAccount);
      const transientStake = await ctx.balance(ctx.transientAt(seed3));
      const reservePre = await ctx.balance(ctx.pool.reserveStakeAccount);
      await ctx.moveEpochForwardAndUpdatePool();
      info = await ctx.validatorInfo();
      assert.equal(info.status, StakeStatus.ReadyForRemoval);
      assert.isFalse(hasTransientStake(info));
      assert.equal(Number(info.active_stake_lamports), 0);
      assert.isNull(await ctx.connection.getAccountInfo(ctx.validatorStakeAccount), "the validator stake account is gone");
      assert.isNull(await ctx.connection.getAccountInfo(ctx.transientAt(seed3)), "the transient is gone");
      // the stake was still effective during the ending epoch, so the boundary paid both accounts one
      // last reward on their delegation (the balance less the rent) before the merge
      const lastReward = (balance: number) => Math.floor(((balance - ctx.stakeRent) * DEFAULT_EPOCH_REWARD_BPS) / 10000);
      assert.equal(
        await ctx.balance(ctx.pool.reserveStakeAccount),
        reservePre + validatorStake + transientStake + lastReward(validatorStake) + lastReward(transientStake),
        "everything is back in the reserve, plus the last reward"
      );

      await ctx.send([buildCleanupRemovedValidatorEntriesIx(ctx.pool)]);
      assert.equal((await ctx.validatorList()).validators.length, 0);
      for (const poisoned of [poisoned0, poisoned1]) {
        const account = await ctx.connection.getAccountInfo(poisoned);
        assert.ok(account && account.owner.equals(StakeProgram.programId), "the poisoned transients outlive the validator");
      }
    });

    it("while transient stake is in flight every path must use the recorded seed (SPL InvalidSeeds), and that seed merges into it", async () => {
      // a merge that nobody refills leaves nothing behind
      const merged = transientStakeSeedFor(await ctx.validatorInfo());
      await ctx.increaseStake(1 * LAMPORTS_PER_SOL, { transientSeed: merged });
      await ctx.moveEpochForwardAndUpdatePool();
      let info = await ctx.validatorInfo();
      assert.isFalse(hasTransientStake(info));
      assert.equal(recordedTransientStakeSeed(info).toString(), merged.toString());
      assert.isNull(await ctx.connection.getAccountInfo(ctx.transientAt(merged)), "an un-refilled merge leaves nothing behind");

      // put a new activating transient in flight at a fresh seed
      const live = transientStakeSeedFor(info);
      assert.isFalse(live.eq(merged), "a fresh seed never repeats the merged one");
      const amount = 1 * LAMPORTS_PER_SOL;
      await ctx.increaseStake(amount, { transientSeed: live });
      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), live.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);

      // any other seed is rejected by SPL before anything moves, on all three paths
      const other = live.xor(new BN(1));
      await simulateExpectingLog(ctx.connection, await increaseTx(amount, other), ctx.owner.payer, [ctx.stakeManager], wrongSeedLog(live), "increase with a seed other than the recorded one");
      await simulateExpectingLog(ctx.connection, await depositTx(amount, other), user, [], wrongSeedLog(live), "deposit with a seed other than the recorded one");
      await simulateExpectingLog(ctx.connection, await decreaseTx(amount, other), ctx.owner.payer, [ctx.stakeManager], wrongSeedLog(live), "decrease with a seed other than the recorded one");

      // the recorded seed is what clients must keep using while stake is in flight: a deposit with
      // it merges into the live transient
      assert.equal(transientStakeSeedFor(info).toString(), live.toString());
      const sig = await ctx.depositToValidator(user, amount, { transientSeed: live }, userATA);
      await assertEvent(ctx.program, sig, "depositedToSpecificValidator");
      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), live.toString());
      assert.equal(Number(info.transient_stake_lamports), 2 * (amount + ctx.stakeRent));
      assert.equal(await ctx.balance(ctx.transientAt(live)), 2 * (amount + ctx.stakeRent));
    });

    it("remove_validator must be given the transient account recorded in the validator list, not seed 0", async () => {
      // activate some stake, then put a deactivating transient in flight at a fresh seed
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      await ctx.moveEpochForwardAndUpdatePool();
      let info = await ctx.validatorInfo();
      assert.isFalse(hasTransientStake(info));
      const live = transientStakeSeedFor(info);
      assert.isFalse(live.isZero());
      await ctx.decreaseStake(1 * LAMPORTS_PER_SOL, { transientSeed: live });
      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), live.toString());
      assert.isTrue(hasTransientStake(info));

      const removeTx = async (transientSeed: number | BN) =>
        ctx.program.methods.removeValidator().accounts(await ctx.removeValidatorAccounts(transientSeed)).transaction();

      // the old hardcoded seed-0 address no longer matches the list
      await simulateExpectingLog(
        ctx.connection,
        await removeTx(0),
        ctx.owner.payer,
        [],
        "Stake account address not properly derived from the validator address",
        "remove_validator with the seed-0 transient"
      );

      // the recorded one does, and the in-flight transient is deactivated along with the validator
      const sig = await ctx.removeValidator(live);
      await assertEvent(ctx.program, sig, "validatorRemoved", { stakeAccount: ctx.validatorStakeAccount });
    });
  });

  /**
   * Anyone can run UpdateValidatorListBalance with no_merge = true on a
   * validator whose transient was activated in an earlier epoch. SPL then only accounts the
   * transient's lamports but stamps the validator as updated this epoch, so the pool looks current
   * while the transient stays unmerged, and SPL refuses to add stake to a transient that is not
   * activating this epoch: every deposit_to_specific_validator with the recorded seed fails for the
   * rest of the epoch. A merge-mode UpdateValidatorListBalance for the validator, which SPL accepts
   * again within the epoch, merges it. `depositToValidatorSeed` (used by the
   * deposit-to-specific-validator script) picks the seed and that prepend together.
   */
  describe("the deposit seed and merge prepend after an outsider's no_merge update", () => {
    const amount = 1 * LAMPORTS_PER_SOL;
    const seedFor = () =>
      depositToValidatorSeed(
        ctx.connection,
        ctx.voteAccount,
        ctx.pool.stakePoolAccount,
        ctx.pool.withdrawAuthorityAccount,
        ctx.pool.validatorListAccount,
        ctx.pool.reserveStakeAccount
      );
    const depositIx = (transientSeed: BN) => {
      const ephemeralSeed = randomStakeSeed();
      return ctx.program.methods
        .depositToSpecificValidator(new BN(amount), transientSeed, ephemeralSeed)
        .accounts(ctx.depositToValidatorAccounts(user.publicKey, userATA, transientSeed, ephemeralSeed))
        .instruction();
    };
    // the outsider's no_merge update for the transient at `recorded`, then the pool balance update the bot sends
    const outsiderNoMergeUpdate = (recorded: BN) =>
      sendAndConfirmTransaction(
        ctx.connection,
        new Transaction().add(
          buildUpdateValidatorListBalanceIx(
            ctx.voteAccount,
            ctx.pool.stakePoolAccount,
            ctx.pool.withdrawAuthorityAccount,
            ctx.pool.validatorListAccount,
            ctx.pool.reserveStakeAccount,
            recorded,
            ctx.validatorSeed,
            true
          ),
          buildUpdateStakePoolBalanceIx(ctx.pool)
        ),
        [attacker],
        { commitment: "confirmed", preflightCommitment: "confirmed" }
      );

    it("with no transient in flight: a fresh seed and nothing to prepend", async () => {
      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 0);
      assert.isFalse(transientStakeSeed.eq(recordedTransientStakeSeed(await ctx.validatorInfo())), "a fresh seed");
      await ctx.depositToValidator(user, amount, { transientSeed: transientStakeSeed }, userATA);
    });

    it("with a transient activating this epoch: the recorded seed and nothing to prepend", async () => {
      await ctx.depositToValidator(user, amount, {}, userATA);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());

      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 0);
      assert.equal(transientStakeSeed.toString(), recorded.toString());
      await ctx.depositToValidator(user, amount, { transientSeed: transientStakeSeed }, userATA);
      assert.equal(Number((await ctx.validatorInfo()).transient_stake_lamports), 2 * (amount + ctx.stakeRent));
    });

    it("with a transient from an earlier epoch left unmerged: the recorded seed fails, the merge prepend and a fresh seed go through", async () => {
      // the validator stake is active, then a deposit puts a transient in flight
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.depositToValidator(user, amount, {}, userATA);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());
      const stale = ctx.transientAt(recorded);

      // next epoch: the outsider's no_merge update, then the pool balance update the bot sends
      ctx.moveEpochForward();
      await outsiderNoMergeUpdate(recorded);
      let info = await ctx.validatorInfo();
      assert.equal(Number(info.last_update_epoch), ctx.epoch(), "the validator counts as updated");
      assert.isTrue(hasTransientStake(info), "but its transient is still there");

      // the recorded seed, which clients used to pass, fails for the rest of the epoch
      await simulateExpectingLog(
        ctx.connection,
        new Transaction().add(await depositIx(recorded)),
        user,
        [],
        "not activated in epoch",
        "deposit with the recorded seed"
      );

      // what the script sends: the merge first, then the deposit at a fresh seed
      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 1);
      assert.isFalse(transientStakeSeed.eq(recorded), "a merged seed is never reused");
      await sendAndConfirmTransaction(ctx.connection, new Transaction().add(...prepend, await depositIx(transientStakeSeed)), [user], {
        commitment: "confirmed",
        preflightCommitment: "confirmed",
      });

      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), transientStakeSeed.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(stale), 0, "the old transient was merged");
    });

    it("with a transient deactivated in an earlier epoch left unmerged: the merge prepend and a fresh seed go through", async () => {
      // active stake on the validator, then the stake manager's decrease puts a deactivating transient in flight
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.increaseStake(3 * LAMPORTS_PER_SOL);
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.decreaseStake(1 * LAMPORTS_PER_SOL);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());
      const stale = ctx.transientAt(recorded);

      // deactivating this epoch it cannot merge yet: the recorded seed and nothing to prepend, as before
      let choice = await seedFor();
      assert.lengthOf(choice.prepend, 0);
      assert.equal(choice.transientStakeSeed.toString(), recorded.toString());

      // next epoch the transient is inactive, but the outsider's no_merge update leaves it in place
      ctx.moveEpochForward();
      await outsiderNoMergeUpdate(recorded);
      let info = await ctx.validatorInfo();
      assert.equal(Number(info.last_update_epoch), ctx.epoch(), "the validator counts as updated");
      assert.isTrue(hasTransientStake(info), "but its transient is still there");
      await simulateExpectingLog(
        ctx.connection,
        new Transaction().add(await depositIx(recorded)),
        user,
        [],
        "not activated in epoch",
        "deposit with the recorded seed"
      );

      // the merge prepend absorbs it into the reserve, and the deposit goes through at a fresh seed
      choice = await seedFor();
      assert.lengthOf(choice.prepend, 1);
      assert.isFalse(choice.transientStakeSeed.eq(recorded), "a merged seed is never reused");
      await sendAndConfirmTransaction(ctx.connection, new Transaction().add(...choice.prepend, await depositIx(choice.transientStakeSeed)), [user], {
        commitment: "confirmed",
        preflightCommitment: "confirmed",
      });

      info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), choice.transientStakeSeed.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(stale), 0, "the deactivated transient was merged into the reserve");
    });

    it("the stake manager's increase takes the same merge prepend and fresh seed", async () => {
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.increaseStake(amount);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());
      const stale = ctx.transientAt(recorded);
      const increaseIx = (transientSeed: BN) => {
        const ephemeralSeed = randomStakeSeed();
        return ctx.program.methods
          .increaseValidatorStake(new BN(amount), transientSeed, ephemeralSeed)
          .accounts(ctx.rebalanceAccounts(transientSeed, ephemeralSeed))
          .instruction();
      };

      ctx.moveEpochForward();
      await outsiderNoMergeUpdate(recorded);
      await simulateExpectingLog(
        ctx.connection,
        new Transaction().add(await increaseIx(recorded)),
        user,
        [ctx.stakeManager],
        "not activated in epoch",
        "increase with the recorded seed"
      );

      // what the increase-stake script sends: the merge first, then the increase at a fresh seed
      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 1);
      assert.isFalse(transientStakeSeed.eq(recorded), "a merged seed is never reused");
      await ctx.send([...prepend, await increaseIx(transientStakeSeed)], [ctx.stakeManager]);

      const info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), transientStakeSeed.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(stale), 0, "the old transient was merged");
    });

    it("on a validator whose stake was deactivated: nothing to prepend, and the deposit fails with ValidatorStakeNotActive", async () => {
      await ctx.moveEpochForwardAndUpdatePool();
      await ctx.depositToValidator(user, amount, {}, userATA);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());

      // what the permissionless DeactivateDelinquent does, then the bot's no_merge fallback next epoch
      ctx.client.deactivateStake(ctx.validatorStakeAccount);
      ctx.moveEpochForward();
      await outsiderNoMergeUpdate(recorded);

      // a merge into the deactivated validator stake would fail in the stake program, so the
      // deposit goes alone and the Staker rejects it with its own error
      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 0);
      assert.equal(transientStakeSeed.toString(), recorded.toString());
      await expectError(ctx.depositToValidator(user, amount, { transientSeed: transientStakeSeed }, userATA), "ValidatorStakeNotActive");
    });

    it("with the validator further down the list: the merge prepend starts at its index", async () => {
      // a pool where another validator was added first, so the context's validator sits at index 1
      ctx = await TestContext.create({ pool: { maxValidators: 2 } });
      const other = ctx.client.createVoteAccount();
      await ctx.program.methods
        .addValidator(0)
        .accounts({
          ...ctx.addValidatorAccounts(0),
          validatorStakeAccount: findValidatorStakeAccount(other, ctx.pool.stakePoolAccount, 0),
          validatorVoteAccount: other,
        })
        .rpc();
      await ctx.addValidator();
      user = ctx.createUser(20);
      userATA = await ctx.createPoolTokenAccount(user.publicKey, user);
      await ctx.whitelist(user.publicKey);
      await ctx.deposit(user, 10 * LAMPORTS_PER_SOL, userATA);

      // the pool update over both validators, each at its own index; `noMergeTarget` leaves the
      // context validator's transient unmerged, as the outsider's update does
      const updatePool = async (noMergeTarget: boolean = false) => {
        const { validators } = await ctx.validatorList();
        const updates = validators.map((v, index) =>
          buildUpdateValidatorListBalanceIx(
            v.vote_account_address,
            ctx.pool.stakePoolAccount,
            ctx.pool.withdrawAuthorityAccount,
            ctx.pool.validatorListAccount,
            ctx.pool.reserveStakeAccount,
            recordedTransientStakeSeed(v),
            recordedValidatorSeed(v),
            noMergeTarget && v.vote_account_address.equals(ctx.voteAccount),
            index
          )
        );
        await ctx.send([...updates, buildUpdateStakePoolBalanceIx(ctx.pool)]);
      };

      ctx.moveEpochForward();
      await updatePool();
      await ctx.depositToValidator(user, amount, {}, userATA);
      const recorded = recordedTransientStakeSeed(await ctx.validatorInfo());
      const stale = ctx.transientAt(recorded);
      ctx.moveEpochForward();
      await updatePool(true);
      assert.isTrue(hasTransientStake(await ctx.validatorInfo()), "the transient is left unmerged");

      const { transientStakeSeed, prepend } = await seedFor();
      assert.lengthOf(prepend, 1);
      // UpdateValidatorListBalance data: instruction index (u8), start_index (u32), no_merge (bool)
      assert.equal(prepend[0].data.readUInt32LE(1), 1, "the merge starts at the validator's index");
      await ctx.send([...prepend, await depositIx(transientStakeSeed)], [user]);

      const info = await ctx.validatorInfo();
      assert.equal(recordedTransientStakeSeed(info).toString(), transientStakeSeed.toString());
      assert.equal(Number(info.transient_stake_lamports), amount + ctx.stakeRent);
      assert.equal(await ctx.balance(stale), 0, "the old transient was merged");
    });
  });
});
