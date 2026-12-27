// ENGRAM_ORCHESTRATOR selects how events are narrated:
//   not set  The orchestrator. The daemon drains the dirty entries on each poll.
//   1        The same, and the daemon also starts a drain shortly after new events.
//   0        The older replay pipeline.

export function orchestratorEnabled(): boolean {
  return process.env.ENGRAM_ORCHESTRATOR !== "0";
}

export function drainsAfterNewEvents(): boolean {
  return process.env.ENGRAM_ORCHESTRATOR === "1";
}
