/** `orvlet engine …`: dispatched before the agent runtime is loaded (specs/orvlet-engine.md, "Live log stream"). */
export function isEngineInvocation(argv: readonly string[]): boolean {
  return argv[0] === "engine";
}
