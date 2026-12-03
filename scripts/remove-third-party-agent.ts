import { runAgentIx } from "./agent-ix";

// Removes a third-party (custodian) agent. Only a regular agent can do this.
//
// Off-board in this order (spec §9): release or clear every user this agent owns first,
// then remove the agent. Removing first leaves orphaned ThirdPartyUser claims that block
// re-onboarding until a regular agent releases each one with release-third-party-user.
//
// usage: just remove-third-party-agent <agent_address>                      signs with accounts/owner.json
//        just remove-third-party-agent <agent_address> --multisig=<agent>   exports the transaction for Squads
if (require.main === module) {
  runAgentIx(
    "removeThirdPartyAgent",
    "just remove-third-party-agent <agent_address> [--multisig=<agent>]",
    process.argv.slice(2),
  ).catch((error) => {
    console.error("Unexpected error:", error);
    process.exit(1);
  });
}
