/**
 * Bootstraps a LiteSVM instance for one test: the freshly built Staker program, the
 * mainnet SPL Stake Pool and Metaplex Token Metadata programs from `fixtures/`, a funded
 * wallet and one validator vote account to delegate to.
 *
 * Refresh the fixtures with `just dump-fixtures`.
 */
import * as anchor from "@coral-xyz/anchor";
import { Program, Wallet } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { existsSync, readFileSync } from "fs";
import * as path from "path";
import { LiteSVM } from "litesvm";
import { Staker } from "../../target/types/staker";
import { LiteSVMProvider, toAddress } from "./provider";

export * from "./provider";

const TARGET_DIR = path.join(__dirname, "..", "..", "target");
const FIXTURES_DIR = path.join(__dirname, "fixtures");

export const STAKE_POOL_PROGRAM_ID = new PublicKey("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
export const MPL_TOKEN_METADATA_PROGRAM_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

/** Path of a file `anchor build` writes under target/, with a clear error when it has not been built. */
function buildArtifact(...relative: string[]): string {
  const file = path.join(TARGET_DIR, ...relative);
  if (!existsSync(file)) {
    throw new Error(`${file} is missing: build the program first (just build, or just test which builds before testing)`);
  }
  return file;
}

/** The IDL `anchor build` wrote; its `address` is the program id the tests run against. */
export const STAKER_IDL = JSON.parse(readFileSync(buildArtifact("idl", "staker.json"), "utf8")) as Staker;
export const STAKER_PROGRAM_ID = new PublicKey((STAKER_IDL as unknown as { address: string }).address);

/** SOL the suite wallet starts with. */
const WALLET_SOL = 100_000;

/**
 * A new VM with the programs loaded, a funded wallet and one vote account. Everything LiteSVM
 * does is synchronous, so this is safe to call while a `describe` block is being defined.
 */
export function createTestProvider(): LiteSVMProvider {
  const svm = new LiteSVM();
  svm.addProgramFromFile(toAddress(STAKER_PROGRAM_ID), buildArtifact("deploy", "staker.so"));
  svm.addProgramFromFile(toAddress(STAKE_POOL_PROGRAM_ID), path.join(FIXTURES_DIR, "spl_stake_pool.so"));
  svm.addProgramFromFile(toAddress(MPL_TOKEN_METADATA_PROGRAM_ID), path.join(FIXTURES_DIR, "mpl_token_metadata.so"));

  const wallet = Keypair.generate();
  const provider = new LiteSVMProvider(svm, new Wallet(wallet));
  provider.client.fund(wallet.publicKey, BigInt(WALLET_SOL) * BigInt(LAMPORTS_PER_SOL));
  provider.client.createVoteAccount();
  return provider;
}

/** The Staker program client bound to `provider`. */
export function stakerProgram(provider: anchor.Provider): Program<Staker> {
  return new Program<Staker>(STAKER_IDL, provider);
}
