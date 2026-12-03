import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  encodeForSquads,
  parseSigner,
  printSquadsImport,
  signerPubkey,
} from "./squads";
import { getConnection, getStakerProgramId } from "./utils";

export type PauseAction = "pause" | "unpause";

const OWNER_KEYPAIR_PATH = `${process.cwd()}/accounts/owner.json`;

/** Builds the `pause` or `unpause` instruction with `owner` as the signer. Accounts are listed in IDL order. */
export async function buildPauseIx(
  program: Program,
  action: PauseAction,
  owner: PublicKey,
) {
  const accounts = {
    owner,
    access: PublicKey.findProgramAddressSync(
      [Buffer.from("access")],
      program.programId,
    )[0],
    eventAuthority: PublicKey.findProgramAddressSync(
      [Buffer.from("__event_authority")],
      program.programId,
    )[0],
    program: program.programId,
  };
  const method =
    action === "pause" ? program.methods.pause() : program.methods.unpause();
  const ix = await method.accountsStrict(accounts).instruction();
  return { ix, accounts };
}

/**
 * Shared by `pause.ts` and `unpause.ts`.
 * usage: just pause                       signs and sends with accounts/owner.json
 *        just pause --multisig=<owner>    prints the unsigned transaction to import into Squads
 *                                         (TX Builder -> Import)
 */
export async function runPause(action: PauseAction) {
  const signer = parseSigner(process.argv.slice(2), OWNER_KEYPAIR_PATH);
  const owner = signerPubkey(signer);

  // The provider wallet is only used to sign when it is the owner; reads work with any wallet.
  const provider = new AnchorProvider(
    getConnection(),
    new Wallet("keypair" in signer ? signer.keypair : Keypair.generate()),
    { commitment: "confirmed" },
  );
  anchor.setProvider(provider);
  const program = await Program.at(getStakerProgramId(), provider);

  const { ix, accounts } = await buildPauseIx(program, action, owner);
  const fetchAccess = async () =>
    (await (program.account as any).access.fetch(accounts.access)) as {
      owner: PublicKey;
      isPaused: boolean;
    };

  const access = await fetchAccess();
  if (!access.owner.equals(owner)) {
    throw new Error(
      `The staker owner is ${access.owner.toBase58()}, not ${owner.toBase58()}.`,
    );
  }
  if (access.isPaused === (action === "pause")) {
    throw new Error(
      `The staker is already ${action === "pause" ? "paused" : "unpaused"}, nothing to do.`,
    );
  }

  if ("keypair" in signer) {
    const signature = await provider.sendAndConfirm(new Transaction().add(ix), [
      signer.keypair,
    ]);
    console.log(`${action} signature:`, signature);
    console.log("is_paused:", (await fetchAccess()).isPaused);
    return;
  }

  const { blockhash } = await provider.connection.getLatestBlockhash();
  printSquadsImport(action, accounts, encodeForSquads(ix, owner, blockhash));
}

if (require.main === module) {
  runPause("pause").catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
