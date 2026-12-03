import { runAgentIx } from "./agent-ix";

// Clears a user's whitelist status (sets None) as a regular agent. Works on any user, including
// a blacklisted one or one onboarded by a custodian. It does not close a ThirdPartyUser claim:
// use release-third-party-user for that.
//
// usage: just clear-user-status <user_address>                      signs with accounts/owner.json
//        just clear-user-status <user_address> --multisig=<agent>   exports the transaction for Squads
if (require.main === module) {
  runAgentIx(
    "clearUserStatus",
    "just clear-user-status <user_address> [--multisig=<agent>]",
    process.argv.slice(2),
  ).catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
