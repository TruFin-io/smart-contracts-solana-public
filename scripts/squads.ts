import { bs58 } from "@coral-xyz/anchor/dist/cjs/utils/bytes";
import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import * as fs from "fs";

/**
 * Who signs an owner instruction: a local keypair (devnet, testnet) that signs and sends, or a
 * multisig pubkey (the Squads vault on mainnet) for which the unsigned transaction is exported.
 */
export type Signer = { keypair: Keypair } | { pubkey: PublicKey };

const MULTISIG_FLAG = "--multisig=";

/**
 * Parses the script arguments. `--multisig=<pubkey>` selects the export mode for a signer that
 * cannot sign locally; with no arguments the keypair at `keypairPath` signs. Anything else is
 * rejected, so a mistyped flag cannot fall through to signing with the local keypair.
 */
export function parseSigner(args: string[], keypairPath: string): Signer {
  const unknown = args.filter((arg) => !arg.startsWith(MULTISIG_FLAG));
  if (unknown.length > 0 || args.length > 1) {
    throw new Error(
      `Unexpected arguments: ${args.join(" ")}. Usage: [--multisig=<pubkey>]`,
    );
  }
  if (args.length === 1) {
    const value = args[0].slice(MULTISIG_FLAG.length);
    try {
      return { pubkey: new PublicKey(value) };
    } catch {
      throw new Error(`Invalid --multisig pubkey: "${value}"`);
    }
  }
  if (!fs.existsSync(keypairPath)) {
    throw new Error(
      `Keypair file not found: ${keypairPath}. Pass --multisig=<pubkey> to export for Squads instead.`,
    );
  }
  return {
    keypair: Keypair.fromSecretKey(
      Uint8Array.from(JSON.parse(fs.readFileSync(keypairPath, "utf-8"))),
    ),
  };
}

export function signerPubkey(signer: Signer): PublicKey {
  return "keypair" in signer ? signer.keypair.publicKey : signer.pubkey;
}

/**
 * Wraps `ix` in an unsigned legacy transaction paid by `feePayer` and encodes it as the base58
 * string Squads accepts under TX Builder -> Import. The signature slots are left empty for the
 * multisig to fill.
 */
export function encodeForSquads(
  ix: TransactionInstruction,
  feePayer: PublicKey,
  recentBlockhash: string,
): string {
  const tx = new Transaction({ feePayer, recentBlockhash }).add(ix);
  return bs58.encode(
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
  );
}

/** Prints the resolved accounts, to cross-check against the Squads proposal, then the base58 transaction. */
export function printSquadsImport(
  instruction: string,
  accounts: Record<string, PublicKey>,
  base58: string,
): void {
  console.log(
    `${instruction} accounts (check them against the Squads proposal):`,
  );
  for (const [name, pubkey] of Object.entries(accounts)) {
    console.log(`  ${name}: ${pubkey.toBase58()}`);
  }
  console.log(
    "\nIn Squads, open the fee payer's TX Builder, choose Import, paste this base58 transaction,",
  );
  console.log("then create the proposal:\n");
  console.log(base58);
}
