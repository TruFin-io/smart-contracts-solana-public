/**
 * The Staker program's administrative surface: initialization, pause / unpause, the two-step
 * ownership transfer and the stake manager.
 */
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { assert } from "chai";
import { TestContext, assertAccountClosed, assertEvent, expectError } from "./litesvm";

describe("setters", () => {
  let ctx: TestContext;
  let user: Keypair;

  const agentPda = (agent: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("agent"), agent.toBuffer()], ctx.program.programId)[0];
  const stakeManagerPda = (stakeManager: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("stake_manager"), stakeManager.toBuffer()], ctx.program.programId)[0];
  const access = () => ctx.program.account.access.fetch(ctx.accessPda);

  beforeEach(async () => {
    ctx = await TestContext.create();
    user = ctx.createUser();
  });

  describe("initialization", () => {
    it("Initializes the staker and emits the init event", async () => {
      const fresh = await TestContext.create({ staker: false });
      const stakeManager = Keypair.generate();

      const sig = await fresh.program.methods
        .initializeStaker()
        .accounts({ ownerInfo: fresh.owner.publicKey, stakeManagerInfo: stakeManager.publicKey })
        .rpc();
      await assertEvent(fresh.program, sig, "stakerInitialized", {
        owner: fresh.owner.publicKey,
        stakeManager: stakeManager.publicKey,
      });

      const accessAccount = await fresh.program.account.access.fetch(fresh.accessPda);
      assert.strictEqual(accessAccount.owner.toString(), fresh.owner.publicKey.toString());
      assert.strictEqual(accessAccount.isPaused, false);

      const [pda] = PublicKey.findProgramAddressSync(
        [Buffer.from("stake_manager"), stakeManager.publicKey.toBuffer()],
        fresh.program.programId
      );
      assert.ok(await fresh.program.account.stakeManager.fetch(pda), "Stake manager should exist");
    });
  });

  describe("pause", () => {
    it("Can pause the staker", async () => {
      const sig = await ctx.pause();
      await assertEvent(ctx.program, sig, "stakerPaused");
      assert.strictEqual((await access()).isPaused, true);
    });

    it("Pausing a paused staker fails", async () => {
      await ctx.pause();
      await expectError(ctx.pause(), "ContractPaused");
    });

    it("Non-owner pausing the staker fails", async () => {
      await expectError(
        ctx.program.methods.pause().accountsPartial({ owner: user.publicKey }).signers([user]).rpc(),
        "NotAuthorized"
      );
    });

    it("Can unpause the staker", async () => {
      await ctx.pause();
      const sig = await ctx.unpause();
      await assertEvent(ctx.program, sig, "stakerUnpaused");
      assert.strictEqual((await access()).isPaused, false);
    });

    it("Unpausing an unpaused staker fails", async () => {
      await expectError(ctx.unpause(), "NotPaused");
    });

    it("Non-owner unpausing the staker fails", async () => {
      await ctx.pause();
      await expectError(
        ctx.program.methods.unpause().accountsPartial({ owner: user.publicKey }).signers([user]).rpc(),
        "NotAuthorized"
      );
    });
  });

  describe("ownership", () => {
    it("Can set a pending owner", async () => {
      const pendingOwner = Keypair.generate();
      const sig = await ctx.program.methods.setPendingOwner(pendingOwner.publicKey).rpc();
      await assertEvent(ctx.program, sig, "setPendingOwner", {
        currentOwner: ctx.owner.publicKey,
        pendingOwner: pendingOwner.publicKey,
      });
      assert.strictEqual((await access()).pendingOwner.toString(), pendingOwner.publicKey.toString());
    });

    it("Can set the pending owner twice", async () => {
      await ctx.program.methods.setPendingOwner(Keypair.generate().publicKey).rpc();
      await ctx.program.methods.setPendingOwner(user.publicKey).rpc();
      assert.strictEqual((await access()).pendingOwner.toString(), user.publicKey.toString());
    });

    it("Non-owner setting the pending owner fails", async () => {
      await expectError(
        ctx.program.methods
          .setPendingOwner(Keypair.generate().publicKey)
          .accountsPartial({ owner: user.publicKey })
          .signers([user])
          .rpc(),
        "NotAuthorized"
      );
    });

    it("Can claim ownership", async () => {
      await ctx.program.methods.setPendingOwner(user.publicKey).rpc();
      const sig = await ctx.program.methods.claimOwnership().accounts({ pendingOwner: user.publicKey }).signers([user]).rpc();
      await assertEvent(ctx.program, sig, "claimedOwnership", { oldOwner: ctx.owner.publicKey, newOwner: user.publicKey });

      const accessAccount = await access();
      assert.strictEqual(accessAccount.owner.toString(), user.publicKey.toString());
      assert.strictEqual(accessAccount.pendingOwner, null);

      // the new owner is now an agent
      assert.ok(await ctx.program.account.agent.fetch(agentPda(user.publicKey)), "New owner's agent account should exist");
    });

    it("Claiming ownership with no pending owner fails", async () => {
      await expectError(
        ctx.program.methods.claimOwnership().accounts({ pendingOwner: ctx.owner.publicKey }).rpc(),
        "PendingOwnerNotSet"
      );
    });

    it("Claiming ownership with a non-pending owner fails, including the owner claiming for itself", async () => {
      await ctx.program.methods.setPendingOwner(user.publicKey).rpc();
      await expectError(ctx.program.methods.claimOwnership().accounts({ pendingOwner: ctx.owner.publicKey }).rpc(), "NotPendingOwner");
      const stranger = ctx.createUser();
      await expectError(
        ctx.program.methods.claimOwnership().accounts({ pendingOwner: stranger.publicKey }).signers([stranger]).rpc(),
        "NotPendingOwner"
      );

      // the real pending owner still can
      await ctx.program.methods.claimOwnership().accounts({ pendingOwner: user.publicKey }).signers([user]).rpc();
      assert.strictEqual((await access()).owner.toString(), user.publicKey.toString());
    });

    it("Existing agent can claim ownership", async () => {
      await ctx.addAgent(user.publicKey);
      const agentLamportsBefore = (await ctx.connection.getAccountInfo(agentPda(user.publicKey))).lamports;
      const userLamportsBefore = await ctx.balance(user.publicKey);

      await ctx.program.methods.setPendingOwner(user.publicKey).rpc();
      const sig = await ctx.program.methods.claimOwnership().accounts({ pendingOwner: user.publicKey }).signers([user]).rpc();
      await assertEvent(ctx.program, sig, "claimedOwnership", { newOwner: user.publicKey });

      // the existing agent account is reused, so the new owner pays no rent
      assert.strictEqual((await ctx.connection.getAccountInfo(agentPda(user.publicKey))).lamports, agentLamportsBefore);
      assert.strictEqual(await ctx.balance(user.publicKey), userLamportsBefore);
    });

    it("Can claim ownership when the new owner's agent account address is pre-funded", async () => {
      const newOwner = ctx.createUser(1);

      // anyone can send lamports to the agent account address before it is created
      await ctx.send([
        SystemProgram.transfer({
          fromPubkey: ctx.owner.publicKey,
          toPubkey: agentPda(newOwner.publicKey),
          lamports: LAMPORTS_PER_SOL / 100,
        }),
      ]);

      await ctx.program.methods.setPendingOwner(newOwner.publicKey).rpc();
      await ctx.program.methods.claimOwnership().accounts({ pendingOwner: newOwner.publicKey }).signers([newOwner]).rpc();

      assert.strictEqual((await access()).owner.toString(), newOwner.publicKey.toString());
      assert.ok(await ctx.program.account.agent.fetch(agentPda(newOwner.publicKey)), "New owner's agent account should exist");
    });
  });

  describe("stake manager", () => {
    it("Non-owner setting the new stake manager fails", async () => {
      await expectError(
        ctx.program.methods
          .setStakeManager()
          .accountsPartial({
            owner: user.publicKey,
            newStakeManager: Keypair.generate().publicKey,
            oldStakeManager: ctx.stakeManager.publicKey,
          })
          .signers([user])
          .rpc(),
        "NotAuthorized"
      );
    });

    it("Setting a new stake manager with an invalid old stake manager fails", async () => {
      // a funded account that is not the stake manager: its stake_manager PDA does not exist
      const invalidOldStakeManager = ctx.createUser(1);
      await expectError(
        ctx.program.methods
          .setStakeManager()
          .accounts({ newStakeManager: Keypair.generate().publicKey, oldStakeManager: invalidOldStakeManager.publicKey })
          .rpc(),
        "AccountNotInitialized"
      );
    });

    it("Can set the stake manager", async () => {
      const newStakeManager = Keypair.generate();
      const sig = await ctx.program.methods
        .setStakeManager()
        .accounts({ newStakeManager: newStakeManager.publicKey, oldStakeManager: ctx.stakeManager.publicKey })
        .rpc();
      await assertEvent(ctx.program, sig, "stakeManagerSet", {
        oldStakeManager: ctx.stakeManager.publicKey,
        newStakeManager: newStakeManager.publicKey,
      });

      assert.ok(await ctx.program.account.stakeManager.fetch(stakeManagerPda(newStakeManager.publicKey)), "Stake manager should exist");
      await assertAccountClosed(
        ctx.program.account.stakeManager.fetch(stakeManagerPda(ctx.stakeManager.publicKey)),
        "old stake manager"
      );
    });
  });
});
