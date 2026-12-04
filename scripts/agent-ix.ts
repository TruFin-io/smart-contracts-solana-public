import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  encodeForSquads,
  parseSigner,
  printSquadsImport,
  signerPubkey,
} from "./squads";
import { getConnection, getStakerProgramId } from "./utils";

/** The regular-agent instructions that take one address as their argument. */
export type AgentIxName =
  | "addThirdPartyAgent"
  | "removeThirdPartyAgent"
  | "agentReleaseThirdPartyUser"
  | "clearUserStatus";

const OWNER_KEYPAIR_PATH = `${process.cwd()}/accounts/owner.json`;

function pda(program: Program, seed: string, key?: PublicKey): PublicKey {
  const seeds = key ? [Buffer.from(seed), key.toBuffer()] : [Buffer.from(seed)];
  return PublicKey.findProgramAddressSync(seeds, program.programId)[0];
}

/**
 * Builds `name` with `agent` as the signer and `target` (an agent or a user address, depending on
 * the instruction) as the argument. Accounts are listed in IDL order.
 */
export async function buildAgentIx(
  program: Program,
  name: AgentIxName,
  agent: PublicKey,
  target: PublicKey,
) {
  const agentAccount = pda(program, "agent", agent);
  const tail = {
    eventAuthority: pda(program, "__event_authority"),
    program: program.programId,
  };
  let accounts: Record<string, PublicKey>;
  let method;
  switch (name) {
    case "addThirdPartyAgent":
      accounts = {
        signer: agent,
        newThirdPartyAgentAccount: pda(program, "third_party_agent", target),
        agentAccount,
        systemProgram: SystemProgram.programId,
        ...tail,
      };
      method = program.methods.addThirdPartyAgent(target);
      break;
    case "removeThirdPartyAgent":
      accounts = {
        signer: agent,
        thirdPartyAgentAccountToRemove: pda(
          program,
          "third_party_agent",
          target,
        ),
        agentAccount,
        ...tail,
      };
      method = program.methods.removeThirdPartyAgent(target);
      break;
    case "agentReleaseThirdPartyUser":
      accounts = {
        signer: agent,
        agentAccount,
        thirdPartyUser: pda(program, "third_party_user", target),
        ...tail,
      };
      method = program.methods.agentReleaseThirdPartyUser(target);
      break;
    case "clearUserStatus":
      accounts = {
        signer: agent,
        userWhitelistAccount: pda(program, "user", target),
        agentAccount,
        systemProgram: SystemProgram.programId,
        ...tail,
      };
      method = program.methods.clearUserStatus(target);
      break;
  }
  const ix = await method.accountsStrict(accounts).instruction();
  return { ix, accounts };
}

/**
 * Shared by the regular-agent scripts. `argv` is `<address> [--multisig=<agent>]`.
 *   just <script> <address>                     signs and sends with accounts/owner.json
 *   just <script> <address> --multisig=<agent>  prints the unsigned transaction to import into
 *                                               Squads (TX Builder -> Import); `agent` is the
 *                                               multisig vault that holds the agent PDA
 */
export async function runAgentIx(
  name: AgentIxName,
  usage: string,
  argv: string[],
) {
  let target: PublicKey;
  try {
    target = new PublicKey(argv[0] ?? "");
  } catch {
    throw new Error(`Usage: ${usage}`);
  }
  const signer = parseSigner(argv.slice(1), OWNER_KEYPAIR_PATH);
  const agent = signerPubkey(signer);

  // The provider wallet is only used to sign when it is the agent; reads work with any wallet.
  const provider = new AnchorProvider(
    getConnection(),
    new Wallet("keypair" in signer ? signer.keypair : Keypair.generate()),
    { commitment: "confirmed" },
  );
  anchor.setProvider(provider);
  const program = await Program.at(getStakerProgramId(), provider);

  const { ix, accounts } = await buildAgentIx(program, name, agent, target);
  if (!(await provider.connection.getAccountInfo(accounts.agentAccount))) {
    throw new Error(
      `${agent.toBase58()} is not a registered agent (no agent PDA at ${accounts.agentAccount.toBase58()}).`,
    );
  }

  if ("keypair" in signer) {
    console.log(`${name}(${target.toBase58()}) accounts:`);
    for (const [key, pubkey] of Object.entries(accounts)) {
      console.log(`  ${key}: ${pubkey.toBase58()}`);
    }
    const signature = await provider.sendAndConfirm(new Transaction().add(ix), [
      signer.keypair,
    ]);
    console.log(`${name} signature:`, signature);
    return;
  }

  const { blockhash } = await provider.connection.getLatestBlockhash();
  printSquadsImport(name, accounts, encodeForSquads(ix, agent, blockhash));
}
