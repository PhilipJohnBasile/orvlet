import type { TraceContext } from "../tracing/tracer.js";
import type { BrowserBackendDescriptor } from "./browser-control-context.js";
import type { BrowserCommand } from "./browser-control-command.js";
import type { BrowserCommandResult } from "./browser-control-result.js";

export * from "./browser-control-context.js";
export * from "./browser-control-command.js";
export * from "./browser-control-result.js";

export interface BrowserControlExecuteInput {
  /** accurately runtime backend id; Not only can communicate iab/extension/cdp family. */
  browserId: string;
  browserGeneration: number;
  sessionId: string;
  turnId?: string;
  command: BrowserCommand;
  /**
   * Set only by the agent's trusted browser broker after the user allowed a held account step
   * (specs/browser-account-actions-v153-row-1374.md); never part of the command a cell builds.
   */
  accountActionApproval?: { challengeId: string };
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

export interface BrowserControlListInput {
  sessionId: string;
  turnId?: string;
  traceContext?: TraceContext;
  signal?: AbortSignal;
}

export interface BrowserControlPort {
  /** Only back to finish handheld and now context can be backend, Do not allow falsification stub. */
  list(input: BrowserControlListInput): Promise<BrowserBackendDescriptor[]>;
  execute(input: BrowserControlExecuteInput): Promise<BrowserCommandResult>;
  /** turn Cancelled at the end turn Not yet completed IAB Request, not over session Cleaned tab. */
  turnEnded?(input: BrowserControlListInput): Promise<void>;
  /** session Released when closed browser guest, pending request and lease. */
  closeSession?(input: BrowserControlListInput): Promise<void>;
}
