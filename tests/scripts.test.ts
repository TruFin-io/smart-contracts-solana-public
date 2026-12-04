/**
 * The operational scripts in scripts/: the transactions they export for the Squads multisig must
 * have the shape the program expects, and signing them must do what the script says.
 */
import * as anchor from "@coral-xyz/anchor";
import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { assert } from "chai";
import { AgentIxName, buildAgentIx } from "../scripts/agent-ix";
import { buildPauseIx, PauseAction } from "../scripts/pause";
import { encodeForSquads, parseSigner } from "../scripts/squads";
import { TestContext } from "./litesvm";

describe("scripts", () => {
  let ctx: TestContext;
  let eventAuthority: PublicKey;

  beforeEach(async () => {
    ctx = await TestContext.create();
    [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], ctx.program.programId);
  });

  /** The accounts the program expects, derived here rather than taken from the builder under test. */
  const expectedAccounts = (): Record<string, PublicKey> => ({
    owner: ctx.owner.publicKey,
    access: ctx.accessPda,
    eventAuthority,
    program: ctx.program.programId,
  });

  /** Encodes the instruction the way the scripts do, then decodes it the way Squads will. */
  async function exportAndDecode(ix: TransactionInstruction, feePayer: PublicKey): Promise<Transaction> {
    const { blockhash } = await ctx.connection.getLatestBlockhash();
    return Transaction.from(bs58.decode(encodeForSquads(ix, feePayer, blockhash)));
  }

  /**
   * Checks the decoded transaction against the IDL definition of `name`: the discriminator
   * followed by the encoded arguments, and the expected accounts in IDL order. The fee payer is
   * always writable in the compiled message, so it is accepted as writable even where an IDL
   * leaves it read-only.
   */
  function assertShape(tx: Transaction, name: string, feePayer: PublicKey, accounts: Record<string, PublicKey>, args: Buffer = Buffer.alloc(0)) {
    const idlIx = ctx.program.idl.instructions.find((ix) => ix.name === name);
    assert.isDefined(idlIx, `IDL instruction ${name}`);

    assert.isTrue(tx.feePayer.equals(feePayer), "fee payer");
    assert.strictEqual(tx.instructions.length, 1);
    assert.isTrue(
      tx.signatures.every((s) => s.signature === null),
      "export must be unsigned"
    );

    const ix = tx.instructions[0];
    assert.isTrue(ix.programId.equals(ctx.program.programId), "program id");
    assert.deepStrictEqual(ix.data, Buffer.concat([Buffer.from(idlIx.discriminator), args]), "discriminator + arguments");

    const expected = Object.entries(accounts);
    assert.strictEqual(ix.keys.length, idlIx.accounts.length);
    assert.strictEqual(expected.length, idlIx.accounts.length);
    idlIx.accounts.forEach((account, i) => {
      const idlAccount = account as { signer?: boolean; writable?: boolean };
      const [accountName, pubkey] = expected[i];
      assert.isTrue(ix.keys[i].pubkey.equals(pubkey), `account ${i} (${accountName})`);
      assert.strictEqual(ix.keys[i].isSigner, !!idlAccount.signer, `account ${i} (${accountName}) signer`);
      assert.strictEqual(
        ix.keys[i].isWritable,
        !!idlAccount.writable || pubkey.equals(feePayer),
        `account ${i} (${accountName}) writable`
      );
    });
  }

  async function signAndSend(tx: Transaction): Promise<void> {
    const signed = await ctx.owner.signTransaction(tx);
    const signature = await ctx.connection.sendRawTransaction(signed.serialize());
    await ctx.connection.confirmTransaction(signature, "confirmed");
  }

  const isPaused = async () => (await ctx.program.account.access.fetch(ctx.accessPda)).isPaused;

  describe("pause and unpause (just pause / just unpause --multisig=<owner>)", () => {
    for (const action of ["pause", "unpause"] as PauseAction[]) {
      it(`exports ${action} with the owner as fee payer and the program's accounts in order`, async () => {
        const { ix, accounts } = await buildPauseIx(ctx.program as unknown as anchor.Program, action, ctx.owner.publicKey);
        assert.deepStrictEqual(accounts, expectedAccounts());
        assertShape(await exportAndDecode(ix, ctx.owner.publicKey), action, ctx.owner.publicKey, expectedAccounts());
      });
    }

    it("signing the exported pause transaction pauses the staker", async () => {
      assert.isFalse(await isPaused());
      const { ix } = await buildPauseIx(ctx.program as unknown as anchor.Program, "pause", ctx.owner.publicKey);
      await signAndSend(await exportAndDecode(ix, ctx.owner.publicKey));
      assert.isTrue(await isPaused());
    });

    it("signing the exported unpause transaction unpauses the staker", async () => {
      await ctx.pause();
      assert.isTrue(await isPaused());
      const { ix } = await buildPauseIx(ctx.program as unknown as anchor.Program, "unpause", ctx.owner.publicKey);
      await signAndSend(await exportAndDecode(ix, ctx.owner.publicKey));
      assert.isFalse(await isPaused());
    });
  });

  describe("third-party whitelisting (just add-third-party-agent / remove-third-party-agent / release-third-party-user / clear-user-status --multisig=<agent>)", () => {
    let custodian: Keypair; // the third-party agent the scripts register and remove
    let user: PublicKey; // onboarded by the custodian, then released and cleared

    beforeEach(() => {
      // the custodian funds the rent of the claims it creates
      custodian = ctx.createUser(10);
      user = Keypair.generate().publicKey;
    });

    const pda = (seed: string, key: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from(seed), key.toBuffer()], ctx.program.programId)[0];

    /** The accounts the program expects, in IDL order, signed by the owner (a regular agent since init). */
    function expectedAgentAccounts(name: AgentIxName, target: PublicKey): Record<string, PublicKey> {
      const signer = ctx.owner.publicKey;
      const agentAccount = pda("agent", signer);
      const tail = { eventAuthority, program: ctx.program.programId };
      switch (name) {
        case "addThirdPartyAgent":
          return { signer, newThirdPartyAgentAccount: pda("third_party_agent", target), agentAccount, systemProgram: SystemProgram.programId, ...tail };
        case "removeThirdPartyAgent":
          return { signer, thirdPartyAgentAccountToRemove: pda("third_party_agent", target), agentAccount, ...tail };
        case "agentReleaseThirdPartyUser":
          return { signer, agentAccount, thirdPartyUser: pda("third_party_user", target), ...tail };
        case "clearUserStatus":
          return { signer, userWhitelistAccount: pda("user", target), agentAccount, systemProgram: SystemProgram.programId, ...tail };
      }
    }

    /** Builds `name` as the script does, checks the export, then signs and sends it as the owner would. */
    async function buildCheckAndSend(name: AgentIxName, target: PublicKey) {
      const { ix, accounts } = await buildAgentIx(ctx.program as unknown as anchor.Program, name, ctx.owner.publicKey, target);
      const expected = expectedAgentAccounts(name, target);
      assert.deepStrictEqual(accounts, expected);
      const tx = await exportAndDecode(ix, ctx.owner.publicKey);
      assertShape(tx, name, ctx.owner.publicKey, expected, target.toBuffer());
      await signAndSend(tx);
    }

    const registerCustodian = () => ctx.program.methods.addThirdPartyAgent(custodian.publicKey).rpc();
    const onboardUser = () =>
      ctx.program.methods.thirdPartyAddUserToWhitelist(user).accountsPartial({ signer: custodian.publicKey }).signers([custodian]).rpc();
    const status = async () => JSON.stringify((await ctx.program.account.userStatus.fetch(pda("user", user))).status);

    it("add-third-party-agent registers the custodian", async () => {
      await buildCheckAndSend("addThirdPartyAgent", custodian.publicKey);
      assert.isNotNull(await ctx.program.account.thirdPartyAgent.fetchNullable(pda("third_party_agent", custodian.publicKey)));
    });

    it("release-third-party-user closes the custodian's claim and keeps the user's status", async () => {
      await registerCustodian();
      await onboardUser();
      assert.isNotNull(await ctx.program.account.thirdPartyUser.fetchNullable(pda("third_party_user", user)));

      await buildCheckAndSend("agentReleaseThirdPartyUser", user);
      assert.isNull(await ctx.program.account.thirdPartyUser.fetchNullable(pda("third_party_user", user)));
      assert.equal(await status(), JSON.stringify({ whitelisted: {} }));
    });

    it("clear-user-status resets a released user to None", async () => {
      await registerCustodian();
      await onboardUser();
      await ctx.program.methods.agentReleaseThirdPartyUser(user).rpc();
      assert.equal(await status(), JSON.stringify({ whitelisted: {} }), "released, still whitelisted");

      await buildCheckAndSend("clearUserStatus", user);
      assert.equal(await status(), JSON.stringify({ none: {} }));
    });

    it("remove-third-party-agent closes the custodian's marker", async () => {
      await registerCustodian();
      await buildCheckAndSend("removeThirdPartyAgent", custodian.publicKey);
      assert.isNull(await ctx.program.account.thirdPartyAgent.fetchNullable(pda("third_party_agent", custodian.publicKey)));
    });
  });

  describe("parseSigner", () => {
    const keypairPath = `${process.cwd()}/accounts/owner.json`;
    const pubkey = anchor.web3.Keypair.generate().publicKey;

    it("returns the multisig pubkey from --multisig=<pubkey>", () => {
      const signer = parseSigner([`--multisig=${pubkey.toBase58()}`], keypairPath);
      assert.isTrue("pubkey" in signer && signer.pubkey.equals(pubkey));
    });

    it("loads the keypair when there are no arguments", () => {
      const signer = parseSigner([], keypairPath);
      assert.isTrue("keypair" in signer);
    });

    it("rejects a missing keypair file", () => {
      assert.throws(() => parseSigner([], "/nonexistent/owner.json"), /Keypair file not found/);
    });

    it("rejects an invalid multisig pubkey", () => {
      assert.throws(() => parseSigner(["--multisig=not-a-pubkey"], keypairPath), /Invalid --multisig pubkey/);
    });

    it("rejects arguments other than --multisig=<pubkey>", () => {
      assert.throws(() => parseSigner(["--multisig", pubkey.toBase58()], keypairPath), /Unexpected arguments/);
      assert.throws(() => parseSigner(["pause"], keypairPath), /Unexpected arguments/);
      assert.throws(() => parseSigner([`--multisig=${pubkey.toBase58()}`, "extra"], keypairPath), /Unexpected arguments/);
    });
  });
});
