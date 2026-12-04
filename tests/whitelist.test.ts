/**
 * Whitelisting: the agents who manage it, the user statuses they set, and the third-party agents
 * (custodians) who may onboard users of their own. None of this needs a stake pool; the atomic
 * third-party onboarding + deposit flow lives in staking.test.ts.
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { assert } from "chai";
import { TestContext, assertAccountClosed, assertEvent, expectError } from "./litesvm";

describe("whitelist", () => {
  let ctx: TestContext;
  let user: Keypair;
  let agent: Keypair;

  const agentPda = (agent: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("agent"), agent.toBuffer()], ctx.program.programId)[0];
  const userStatusPda = (user: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("user"), user.toBuffer()], ctx.program.programId)[0];
  const thirdPartyAgentPda = (agent: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("third_party_agent"), agent.toBuffer()], ctx.program.programId)[0];
  const thirdPartyUserPda = (user: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("third_party_user"), user.toBuffer()], ctx.program.programId)[0];

  const status = async (user: PublicKey) => JSON.stringify((await ctx.program.account.userStatus.fetch(userStatusPda(user))).status);

  beforeEach(async () => {
    ctx = await TestContext.create();
    user = ctx.createUser();
    agent = ctx.createUser();
  });

  describe("agents", () => {
    it("Can add an agent", async () => {
      const sig = await ctx.addAgent(agent.publicKey);
      await assertEvent(ctx.program, sig, "agentAdded", { newAgent: agent.publicKey });
      assert.ok(await ctx.program.account.agent.fetch(agentPda(agent.publicKey)), "Agent account should exist");
    });

    it("Adding an existing agent fails", async () => {
      await ctx.addAgent(agent.publicKey);
      // the agent PDA already exists, so `init` fails in the system program (custom error 0x0)
      await expectError(ctx.addAgent(agent.publicKey), 0);
    });

    it("Non-agent adding an agent fails", async () => {
      // the target is an existing agent: the signer's agent account is checked before the `init` collision
      await ctx.addAgent(agent.publicKey);
      await expectError(
        ctx.program.methods.addAgent(agent.publicKey).accounts({ signer: user.publicKey }).signers([user]).rpc(),
        "AccountNotInitialized"
      );
    });

    it("Can remove an agent", async () => {
      await ctx.addAgent(agent.publicKey);
      const sig = await ctx.removeAgent(agent.publicKey);
      await assertEvent(ctx.program, sig, "agentRemoved", { removedAgent: agent.publicKey });
      await assertAccountClosed(ctx.program.account.agent.fetch(agentPda(agent.publicKey)), "removed agent");
    });

    it("Removing a non-existent agent fails", async () => {
      await expectError(ctx.removeAgent(agent.publicKey), "AccountNotInitialized");
    });

    it("Non-agent removing an agent fails", async () => {
      await ctx.addAgent(agent.publicKey);
      await expectError(
        ctx.program.methods.removeAgent(agent.publicKey).accounts({ signer: user.publicKey }).signers([user]).rpc(),
        "AccountNotInitialized"
      );
    });

    it("Cannot remove the owner as an agent", async () => {
      await ctx.addAgent(agent.publicKey);
      await expectError(
        ctx.program.methods.removeAgent(ctx.owner.publicKey).accounts({ signer: agent.publicKey }).signers([agent]).rpc(),
        "CannotRemoveOwner"
      );
    });

    it("Agent cannot remove themselves", async () => {
      await ctx.addAgent(agent.publicKey);
      await expectError(
        ctx.program.methods.removeAgent(agent.publicKey).accounts({ signer: agent.publicKey }).signers([agent]).rpc(),
        "CannotRemoveSelf"
      );
      assert.ok(await ctx.program.account.agent.fetch(agentPda(agent.publicKey)), "Agent account should exist");
    });

    it("Agent can remove a different agent", async () => {
      await ctx.addAgent(agent.publicKey);
      const other = Keypair.generate();
      await ctx.addAgent(other.publicKey);

      const sig = await ctx.program.methods
        .removeAgent(other.publicKey)
        .accounts({ signer: agent.publicKey })
        .signers([agent])
        .rpc();
      await assertEvent(ctx.program, sig, "agentRemoved", { removedAgent: other.publicKey });
      assert.isNull(await ctx.connection.getAccountInfo(agentPda(other.publicKey)), "Removed agent account should not exist");
    });

    it("New owner is a protected agent after an ownership transfer", async () => {
      await ctx.addAgent(agent.publicKey);

      // transfer ownership to a key that is not an agent yet
      const newOwner = ctx.createUser(1);
      await ctx.program.methods.setPendingOwner(newOwner.publicKey).rpc();
      await ctx.program.methods.claimOwnership().accounts({ pendingOwner: newOwner.publicKey }).signers([newOwner]).rpc();

      // the new owner's agent account cannot be removed
      await expectError(
        ctx.program.methods.removeAgent(newOwner.publicKey).accounts({ signer: agent.publicKey }).signers([agent]).rpc(),
        "CannotRemoveOwner"
      );

      // the former owner is still an agent and cannot remove themselves
      await expectError(ctx.removeAgent(ctx.owner.publicKey), "CannotRemoveSelf");

      // the new owner can remove the former owner as an agent
      await ctx.program.methods
        .removeAgent(ctx.owner.publicKey)
        .accounts({ signer: newOwner.publicKey })
        .signers([newOwner])
        .rpc();
      assert.isNull(await ctx.connection.getAccountInfo(agentPda(ctx.owner.publicKey)), "Former owner's agent account should not exist");

      // handing ownership back makes the original owner an agent again
      await ctx.program.methods
        .setPendingOwner(ctx.owner.publicKey)
        .accountsPartial({ owner: newOwner.publicKey })
        .signers([newOwner])
        .rpc();
      await ctx.program.methods.claimOwnership().accounts({ pendingOwner: ctx.owner.publicKey }).rpc();
      assert.ok(await ctx.program.account.agent.fetch(agentPda(ctx.owner.publicKey)), "Owner's agent account should exist");
    });
  });

  describe("users", () => {
    it("Can add a user to the whitelist", async () => {
      const sig = await ctx.whitelist(user.publicKey);
      await assertEvent(ctx.program, sig, "whitelistingStatusChanged", {
        user: user.publicKey,
        oldStatus: { none: {} },
        newStatus: { whitelisted: {} },
      });
      assert.equal(await status(user.publicKey), JSON.stringify({ whitelisted: {} }));
    });

    it("Adding a whitelisted user to the whitelist fails", async () => {
      await ctx.whitelist(user.publicKey);
      await expectError(ctx.whitelist(user.publicKey), "AlreadyWhitelisted");
    });

    it("Can add a user to the blacklist", async () => {
      await ctx.whitelist(user.publicKey);
      const sig = await ctx.blacklist(user.publicKey);
      await assertEvent(ctx.program, sig, "whitelistingStatusChanged", {
        user: user.publicKey,
        oldStatus: { whitelisted: {} },
        newStatus: { blacklisted: {} },
      });
      assert.equal(await status(user.publicKey), JSON.stringify({ blacklisted: {} }));
    });

    it("Adding a blacklisted user to the blacklist fails", async () => {
      await ctx.blacklist(user.publicKey);
      await expectError(ctx.blacklist(user.publicKey), "AlreadyBlacklisted");
    });

    it("Non-agent adding a user to the blacklist fails", async () => {
      await expectError(
        ctx.program.methods.addUserToBlacklist(agent.publicKey).accounts({ signer: user.publicKey }).signers([user]).rpc(),
        "AccountNotInitialized"
      );
    });

    it("Can clear a user's status", async () => {
      await ctx.blacklist(user.publicKey);
      const sig = await ctx.clearStatus(user.publicKey);
      await assertEvent(ctx.program, sig, "whitelistingStatusChanged", {
        user: user.publicKey,
        oldStatus: { blacklisted: {} },
        newStatus: { none: {} },
      });
      assert.equal(await status(user.publicKey), JSON.stringify({ none: {} }));
    });

    it("Clearing the status of a cleared user fails", async () => {
      await ctx.blacklist(user.publicKey);
      await ctx.clearStatus(user.publicKey);
      await expectError(ctx.clearStatus(user.publicKey), "AlreadyCleared");
    });

    it("Clearing the status of a new user fails", async () => {
      await expectError(ctx.clearStatus(user.publicKey), "AlreadyCleared");
    });

    it("Non-agent clearing a user's status fails", async () => {
      await ctx.whitelist(agent.publicKey);
      await expectError(
        ctx.program.methods.clearUserStatus(agent.publicKey).accounts({ signer: user.publicKey }).signers([user]).rpc(),
        "AccountNotInitialized"
      );
    });
  });

  describe("third-party agents", () => {
    let custodian: Keypair;

    beforeEach(() => {
      custodian = ctx.createUser();
    });

    it("A regular agent can register a third-party agent", async () => {
      const sig = await ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
      await assertEvent(ctx.program, sig, "thirdPartyAgentAdded", { agent: custodian.publicKey });
      assert.ok(
        await ctx.program.account.thirdPartyAgent.fetch(thirdPartyAgentPda(custodian.publicKey)),
        "third-party agent account should exist"
      );
    });

    it("A random signer cannot register a third-party agent", async () => {
      const stranger = ctx.createUser();
      await expectError(
        ctx.program.methods
          .addThirdPartyAgent(Keypair.generate().publicKey)
          .accountsPartial({ signer: stranger.publicKey })
          .signers([stranger])
          .rpc(),
        "AccountNotInitialized"
      );
    });

    it("A third-party agent cannot register another third-party agent", async () => {
      await ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
      // the custodian holds no regular [b"agent", custodian] PDA
      await expectError(
        ctx.program.methods
          .addThirdPartyAgent(Keypair.generate().publicKey)
          .accountsPartial({ signer: custodian.publicKey })
          .signers([custodian])
          .rpc(),
        "AccountNotInitialized"
      );
    });

    it("A regular agent can remove a third-party agent", async () => {
      await ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
      const sig = await ctx.program.methods.removeThirdPartyAgent(custodian.publicKey).rpc();
      await assertEvent(ctx.program, sig, "thirdPartyAgentRemoved", { agent: custodian.publicKey });
      await assertAccountClosed(
        ctx.program.account.thirdPartyAgent.fetch(thirdPartyAgentPda(custodian.publicKey)),
        "third-party agent account"
      );
    });
  });

  describe("third-party users", () => {
    let custodian: Keypair; // a registered third-party agent
    let custodianB: Keypair; // a second one

    // the custodian whitelists `user`
    const onboard = (user: PublicKey, by: Keypair = custodian) =>
      ctx.program.methods.thirdPartyAddUserToWhitelist(user).accountsPartial({ signer: by.publicKey }).signers([by]).rpc();

    beforeEach(async () => {
      custodian = ctx.createUser();
      custodianB = ctx.createUser();
      await ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
      await ctx.program.methods.addThirdPartyAgent(custodianB.publicKey).rpc();
    });

    // Eligibility: status == None is the security crux
    it("Cannot onboard a user already whitelisted by TruFin", async () => {
      await ctx.whitelist(user.publicKey);
      await expectError(onboard(user.publicKey), "UserNotEligibleForThirdPartyWhitelisting");
    });

    it("Cannot onboard a blacklisted user", async () => {
      await ctx.blacklist(user.publicKey);
      await expectError(onboard(user.publicKey), "UserNotEligibleForThirdPartyWhitelisting");
    });

    it("Cannot onboard a user already whitelisted by another custodian", async () => {
      await onboard(user.publicKey, custodian);
      // init on the existing ThirdPartyUser PDA fails with "already in use"
      await expectError(onboard(user.publicKey, custodianB), "already in use");
      // ownership is unchanged: the user is still claimed by custodian A
      const claim = await ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey));
      assert.strictEqual(claim.agent.toString(), custodian.publicKey.toString());
    });

    // Ownership scoping
    it("A custodian can manage a user it owns but not one owned by another", async () => {
      await onboard(user.publicKey, custodian);

      await expectError(
        ctx.program.methods
          .thirdPartyAddUserToBlacklist(user.publicKey)
          .accountsPartial({ signer: custodianB.publicKey })
          .signers([custodianB])
          .rpc(),
        "NotUserOwner"
      );
      await expectError(
        ctx.program.methods
          .thirdPartyClearUserStatus(user.publicKey)
          .accountsPartial({ signer: custodianB.publicKey })
          .signers([custodianB])
          .rpc(),
        "NotUserOwner"
      );

      // the owning custodian can blacklist its own user
      const sig = await ctx.program.methods
        .thirdPartyAddUserToBlacklist(user.publicKey)
        .accountsPartial({ signer: custodian.publicKey })
        .signers([custodian])
        .rpc();
      await assertEvent(ctx.program, sig, "thirdPartyWhitelistingStatusChanged", {
        agent: custodian.publicKey,
        newStatus: { blacklisted: {} },
      });
      assert.equal(await status(user.publicKey), JSON.stringify({ blacklisted: {} }));
    });

    // Blacklist override: a regular agent's blacklist beats a custodian
    it("A custodian cannot lift a TruFin blacklist on a user it owns", async () => {
      await onboard(user.publicKey, custodian);
      await ctx.blacklist(user.publicKey);

      // the custodian cannot clear the blacklist...
      await expectError(
        ctx.program.methods
          .thirdPartyClearUserStatus(user.publicKey)
          .accountsPartial({ signer: custodian.publicKey })
          .signers([custodian])
          .rpc(),
        "CannotClearBlacklistedUser"
      );
      // ...nor re-whitelist: the ThirdPartyUser PDA still exists, so init fails with "already in use"
      await expectError(onboard(user.publicKey, custodian), "already in use");
      assert.equal(await status(user.publicKey), JSON.stringify({ blacklisted: {} }));
    });

    // Clear releases the claim and allows clean re-onboarding
    it("Clearing a user closes its ThirdPartyUser PDA and allows re-onboarding", async () => {
      await onboard(user.publicKey, custodian);
      await ctx.program.methods
        .thirdPartyClearUserStatus(user.publicKey)
        .accountsPartial({ signer: custodian.publicKey })
        .signers([custodian])
        .rpc();
      assert.equal(await status(user.publicKey), JSON.stringify({ none: {} }));
      await assertAccountClosed(ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey)), "ThirdPartyUser claim");

      // the user can be cleanly re-onboarded, possibly by a different custodian
      await onboard(user.publicKey, custodianB);
      const claim = await ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey));
      assert.strictEqual(claim.agent.toString(), custodianB.publicKey.toString());
    });

    // Agent release: TruFin can force-release any custodian's claim
    it("A regular agent can force-release any custodian's user claim", async () => {
      await onboard(user.publicKey, custodian);

      const stranger = ctx.createUser();
      await expectError(
        ctx.program.methods
          .agentReleaseThirdPartyUser(user.publicKey)
          .accountsPartial({ signer: stranger.publicKey })
          .signers([stranger])
          .rpc(),
        "AccountNotInitialized"
      );

      // a regular TruFin agent releases the claim regardless of the owning custodian
      const sig = await ctx.program.methods.agentReleaseThirdPartyUser(user.publicKey).rpc();
      await assertEvent(ctx.program, sig, "thirdPartyUserReleased", { user: user.publicKey, agent: custodian.publicKey });
      await assertAccountClosed(ctx.program.account.thirdPartyUser.fetch(thirdPartyUserPda(user.publicKey)), "ThirdPartyUser claim");
    });
  });
});
