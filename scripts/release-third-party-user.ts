import { runAgentIx } from "./agent-ix";

// Releases a third-party user claim as a regular agent: closes the ThirdPartyUser PDA whichever
// custodian owns it (rent refunded to the signer), e.g. to recover users orphaned by a removed
// custodian. The user's whitelist status is left untouched: a released user who is still
// Whitelisted must be cleared with clear-user-status before a custodian can onboard them again.
//
// usage: just release-third-party-user <user_address>                      signs with accounts/owner.json
//        just release-third-party-user <user_address> --multisig=<agent>   exports the transaction for Squads
if (require.main === module) {
  runAgentIx(
    "agentReleaseThirdPartyUser",
    "just release-third-party-user <user_address> [--multisig=<agent>]",
    process.argv.slice(2),
  ).catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
