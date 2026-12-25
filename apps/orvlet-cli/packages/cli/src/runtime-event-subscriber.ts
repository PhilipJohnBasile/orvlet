// The runtime's ability to read "cross-turn session subscription".
//
// The modules are separate because there are two different consumers/venues: headless (`prompt-command.ts`) and TUI
// (`tui-prompt-handler.ts` → `tui-session-event-relay.ts`). The capability reader must be independent of any
// venue: if it lives in the headless-exclusive module, the TUI side must import a headless module
// The name "headless reader" is misleading: it only answers whether this runtime's subscriptions can span turns.
import type { SessionEvent } from "@orvlet/contracts";

/**
 * Dynamically read function members from `unknown`.
 *
 * Accepts `unknown` and detects at runtime, **not** to defend against a real `AgentRuntime` (these members are all
 * optional above, but because `RunDependencies.createOrvletApp` is a public injection point (see the note in
 * cli-types.ts: "tests, embedders"), the runtime may be replaced. The `?.` on the selected member will be preserved
 * by TS's narrowing — so the boundary is here, stated as an explicit dynamic read.
 */
export const readRuntimeFunction = (
  source: unknown,
  key: string,
): ((...args: never[]) => unknown) | undefined => {
  if (!source || typeof source !== "object") return undefined;
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "function" ? (value as (...args: never[]) => unknown) : undefined;
};

type RuntimeEventSubscriber = (sink: {
  onSessionEvent: (event: SessionEvent) => void;
}) => () => void;

/**
 * Reads the runtime's cross-turn event subscription.
 *
 * **No silent fallback**: if no subscription is available, return `undefined`; the caller then falls back to the per-turn `onEvent`
 * (visible within a single turn). This is the honest answer to "this host has no capability", not an assumed subscription.
 */
export const readRuntimeEventSubscriber = (
  runtime: unknown,
): RuntimeEventSubscriber | undefined => {
  const subscribe = readRuntimeFunction(runtime, "subscribeEvents");
  if (!subscribe) return undefined;
  return (sink) => {
    const detach = (subscribe as (s: unknown) => unknown).call(runtime, sink);
    return typeof detach === "function" ? (detach as () => void) : () => undefined;
  };
};
