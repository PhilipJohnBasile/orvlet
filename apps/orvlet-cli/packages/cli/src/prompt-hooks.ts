// What `orvlet exec` changes about a headless prompt run (specs/headless-cli.md). `orvlet -p` passes
// nothing.
import type { OrvletAppOptions } from "@orvlet/bootstrap";
import type { RunCaps } from "./prompt-run-outcome.js";

export interface HeadlessPromptHooks {
  /** Replaces the headless broker (which already denies everything that would ask). */
  permissionBroker?: NonNullable<OrvletAppOptions["permissionBroker"]>;
  /** Appended to the text sent to the model (for example the --output-schema instruction). */
  promptSuffix?: string;
  /** Receives the final message after a successful run and output; its result is the exit code. */
  finalize?: (response: string) => Promise<number>;
  /**
   * Checks the final message before the result is written; a reason replaces `completed`
   * (`orvlet exec --output-schema`: `structured_output_retries_exhausted`, specs/sdk-host-control.md).
   */
  terminalReasonFor?: Parameters<RunCaps["terminalReason"]>[3];
  /** Restricted mode (specs/headless-cli.md, "Restricted mode"). */
  restricted?: boolean;
  /** Per-run caps (`--max-turns`, `--max-budget-usd`, `--token-budget`; specs/sdk-host-control.md, row 1894). `maxToolCalls` and `wallTimeMs` are the skill-scenario harness's caps (specs/skill-scenario-eval.md). */
  caps?: { maxTurns?: number; maxCostUsd?: number; tokenBudget?: number; maxToolCalls?: number; wallTimeMs?: number };
  /** `exec --fork <id>`: run in a copy of this stored session (specs/client-protocol-extensions.md, row 1926). */
  forkSessionId?: string;
  /** Verbatim prompt (row 1863): no slash-command dispatch and no `!`/`@` expansion. */
  verbatim?: boolean;
  /** Authoritative per-model-step tool-batch observer (FM #79 / #3430 / #3431). */
  onModelStepToolBatch?: NonNullable<OrvletAppOptions["runtimeConfig"]>["onModelStepToolBatch"];
}
