// Launch and option types for the ACP external agent, and a small abort helper (split from acp-external-agent.ts).
import type { ExternalAgentBindingData, ExternalAgentWorktree } from "@orvlet/contracts";
import type { AcpAgentConnection, AcpConnectionStartOptions, AcpMcpServer, ExternalAgentLogger } from "./acp-connection.js";
import type { ExternalAgentTransportFactory } from "./agent-process.js";

export interface ExternalAgentLaunch {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  installHint: string;
  /** How the agent is reached; absent: its own child process (a kept agent goes through its keeper). */
  transport?: ExternalAgentTransportFactory;
}

export interface AcpExternalAgentOptions {
  binding: ExternalAgentBindingData;
  workspacePath: string;
  /** Canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`) for remote isolation. */
  workspaceIdentity?: string;
  /** Resolves the command on this machine; throws an ExternalAgentError when it is not installed. */
  resolveLaunch(): Promise<ExternalAgentLaunch>;
  /** Asks the Host for a managed worktree; absent when no Host can create one (plain CLI). */
  createWorktree?: (signal: AbortSignal) => Promise<ExternalAgentWorktree>;
  directoryExists(path: string): Promise<boolean>;
  clientVersion: string;
  logger?: ExternalAgentLogger;
  idleTimeoutMs?: number;
  /** Client terminals (row 3099); absent: the agent is told it has none. */
  terminal?: AcpConnectionStartOptions["terminal"];
  /** Opt-in mode-aware approvals (row 3098). */
  approvalPolicy?: AcpConnectionStartOptions["approvalPolicy"];
  /** Scoped Orvlet MCP servers passed to every ACP session (row 3100); absent: none. */
  mcpServers?: AcpConnectionStartOptions["mcpServers"];
  /** User-configured additional project folders forwarded only when the agent advertises v1.35 support (row 3455). */
  additionalDirectories?: AcpConnectionStartOptions["additionalDirectories"];
  /** Builds the server entry that serves one task's omitted history from a snapshot file (row 3178); absent: not offered. */
  handoffReaderServer?: (snapshotFile: string, label: string) => AcpMcpServer | undefined;
  /** Tests only. */
  startConnection?: typeof AcpAgentConnection.start;
  initializeTimeoutMs?: number;
  cancelGraceMs?: number;
}

/** Resolves with the value, or with undefined as soon as `signal` aborts. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
