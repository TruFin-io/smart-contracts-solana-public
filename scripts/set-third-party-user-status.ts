import * as anchor from "@coral-xyz/anchor";
import { AnchorProvider, Program, Wallet } from "@coral-xyz/anchor";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as fs from "fs";
import { getConnection, getStakerProgramId } from "./utils";

// Get the Solana connection
const connection = getConnection();

// get config variables
const staker_program_id = new PublicKey(getStakerProgramId());

// the target statuses and the third-party instruction that sets each one
const STATUSES = ["whitelisted", "blacklisted", "none"] as const;
type Status = (typeof STATUSES)[number];

// A script to set the whitelist status of a user as a third-party (custodian) agent.
//
//   whitelisted  onboards a fresh user (status must be None and unclaimed): claims the user
//                for this agent and sets Whitelisted.
//   blacklisted  blacklists a user owned by this agent.
//   none         clears a user owned by this agent: resets the status to None and closes the
//                ThirdPartyUser claim (rent refunded to the agent) so the user can be onboarded
//                again. A blacklisted user cannot be cleared by a third-party agent.
//
// usage: just set-third-party-user-status <agent_keypair_path> <user_address> <whitelisted|blacklisted|none>
async function main() {
  // parse arguments
  const args = process.argv.slice(2);
  const status = args[2]?.toLowerCase() as Status;
  if (args.length !== 3 || !STATUSES.includes(status)) {
    console.error(
      "Usage: just set-third-party-user-status <agent_keypair_path> <user_address> <whitelisted|blacklisted|none>",
    );
    process.exit(1);
  }
  const agent_keypair = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(args[0], "utf-8"))),
  );
  const user = new PublicKey(args[1]);

  // configure the Anchor provider with the third-party agent as signer and payer
  const provider = new AnchorProvider(connection, new Wallet(agent_keypair), {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);

  // Load the program deployed at the specified address
  const program = await Program.at(staker_program_id, provider);

  // derive the PDAs for logging
  const [thirdPartyUserPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("third_party_user"), user.toBuffer()],
    staker_program_id,
  );
  const [userWhitelistPDA] = PublicKey.findProgramAddressSync(
    [Buffer.from("user"), user.toBuffer()],
    staker_program_id,
  );

  console.log(
    `Agent ${agent_keypair.publicKey.toBase58()} setting user ${user.toBase58()} to ${status}`,
  );
  console.log(`  ThirdPartyUser PDA: ${thirdPartyUserPDA.toBase58()}`);
  console.log(`  UserStatus PDA:     ${userWhitelistPDA.toBase58()}`);

  const method =
    status === "whitelisted"
      ? program.methods.thirdPartyAddUserToWhitelist(user)
      : status === "blacklisted"
        ? program.methods.thirdPartyAddUserToBlacklist(user)
        : program.methods.thirdPartyClearUserStatus(user);

  const tx = await method
    .accounts({
      signer: agent_keypair.publicKey,
    })
    .signers([agent_keypair])
    .rpc();

  console.log(`Set third-party user status (${status}) tx:`, tx);
}

// Run the main function
main().catch((error) => {
  console.error("Unexpected error:", error);
  process.exit(1);
});
