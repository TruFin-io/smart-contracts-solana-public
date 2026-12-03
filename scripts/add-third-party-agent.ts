import { runAgentIx } from "./agent-ix";

// Registers a third-party (custodian) agent. Only a regular agent can do this.
// usage: just add-third-party-agent <agent_address>                      signs with accounts/owner.json
//        just add-third-party-agent <agent_address> --multisig=<agent>   exports the transaction for Squads
if (require.main === module) {
  runAgentIx(
    "addThirdPartyAgent",
    "just add-third-party-agent <agent_address> [--multisig=<agent>]",
    process.argv.slice(2),
  ).catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
