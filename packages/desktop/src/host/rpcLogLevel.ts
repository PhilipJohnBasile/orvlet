import { ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE } from "@orvlet/services/orvlet-agent/orvletAgent";
import { ORVLET_AGENT_PROVIDER_NOT_READY_CODE } from "@orvlet/shared/model-selection-types";

type RpcLogLevel = "debug" | "info" | "warn";

/**
 * Once the host RPC log is at error level, the main log looks as if every RPC failed.
 * Here we derive the minimum level from the message content: FAIL and note log warn, high-frequency output query success logs debug, the rest log info.
 */
export function resolveRpcLogLevel(message: string, ...args: unknown[]): RpcLogLevel {
  // The background details are read once a second, and the success logs would keep flooding; only lower the level of successful queries and keep failed diagnostics.
  if (message.startsWith("[rpc:call] orvlet-agent.backgroundBashOutputV4 OK (")) return "debug";

  // Cold-start `existing-only` sessions-index probes fire before any workspace agent runtime is spawned.
  if (
    message.includes("orvlet-agent.subscribeSessionsIndexV4 FAIL") &&
    args.some(
      (arg) =>
        typeof arg === "object" &&
        arg !== null &&
        "code" in arg &&
        (arg as { code?: unknown }).code === ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE,
    )
  ) {
    return "debug";
  }

  // Watching an optional `.orvlet/workflows` directory before any workflow is saved throws ENOENT by design.
  if (
    message.includes("file-watcher.watch FAIL") &&
    args.some(
      (arg) =>
        arg instanceof Error &&
        arg.message.includes(".orvlet/workflows") &&
        arg.message.includes("ENOENT"),
    )
  ) {
    return "debug";
  }

  // When a workspace is first attached, the provider registry is queried after runtime identity synchronization;
  // Treating this failure with the error code as a held state rather than a service shutdown avoids leaving one warn for every workspace.
  if (
    message.includes("orvlet-session.getWorkspaceRuntimeIdentity FAIL") &&
    args.some(
      (arg) =>
        typeof arg === "object" &&
        arg !== null &&
        "code" in arg &&
        (arg as { code?: unknown }).code === ORVLET_AGENT_PROVIDER_NOT_READY_CODE,
    )
  ) {
    return "info";
  }

  return message.includes(" FAIL ") ? "warn" : "info";
}
