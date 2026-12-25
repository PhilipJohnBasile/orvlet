// ============================================================
// Workspace transcript read interface (implementation of the two workspace methods of DynamicWorkflowRunPort)
// ============================================================
//
// A run of `files.*` / `git.*` / `world.run` is recorded in journal R as `kind ∈ {world-read,
// world-run}` in `dwf_node` maps to `input_json` (Migration 0030) as op and args; `result_json` is the raw result.
// The UI puts them back into the tool cards—the list (without the original text) comes first, and the original text starts separately.
//
// from dynamic-workflow-run-service.ts; the document already covers max-lines and the goods and the debts
// The same applies to artifact-read.ts.
//
// **Authorization chain** (same discipline as readArtifact; both queries go):
//
//   Caller runId
//        ├─① Does dwf_run exist? no ⇒ undefined
//        ├─② Does the row's parent_session_id == this service's parent session? ⇒ undefined
//        └─③ Only the touch point
//
// The list is also authorized, not just the original text: the `files.read` text is the workspace file, and the list args is the path and
// Command to—"Both are not your run" I reject all. - Three refusals return undefined (the list is empty /
// not found), Not telling a superpowered calling party which he guessed the right half.

import type { DwfRunIntrospectionQueries, DwfWorldNodeRow } from "@orvlet/adapters/storage";
import type {
  DynamicWorkflowRunError,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  DynamicWorkflowRunWorkspaceNodeResultQuery,
  DynamicWorkflowRunWorkspaceNodeSummary,
} from "@orvlet/contracts";
import type { JournalStorePort, NodeRecord } from "@orvlet/dynamic-workflow";

/** The extent of the failure information (= The Contract Side `WORKFLOW_WORKSPACE_LIMITS.maxErrorMessageLength`). */
const ERROR_MESSAGE_MAX_CHARS = 2000;

/**
 * Read with workspace journal. The only source of the signature is adapters of {@link DwfRunIntrospectionQueries}
 * (`import type`, 0 dependency when operating — the same argument as the product: `listWorldNodes` not in the engine
 * {@link JournalStorePort} The engine is never on kind It can only be connected by capacity detection.
 */
interface WorkspaceReadableJournal
  extends JournalStorePort, Pick<DwfRunIntrospectionQueries, "listWorldNodes"> {}

/** journal Whether to bring a workspace reading. Deliberately `supportsArtifactReads` The brothers rather than expanding it (the same argument). */
function supportsWorkspaceReads(journal: JournalStorePort): journal is WorkspaceReadableJournal {
  return typeof (journal as Partial<DwfRunIntrospectionQueries>).listWorldNodes === "function";
}

interface WorkflowWorkspaceReadDeps {
  journal: JournalStorePort;
  /** The Father’s Meeting (= this app Authorization of the chain ② The step is compared to the object. */
  parentSessionId: string;
}

/** Authorized Chain ①②.`getRun` On the engine port, no internal capacity detection is required. */
function authorizeRun(deps: WorkflowWorkspaceReadDeps, runId: string): boolean {
  const run = deps.journal.getRun(runId);
  if (run === undefined) return false;
  // parent_session_id for NULL The Old Man**Not to leave**: "No judgment is not a judgment.”
  return run.parentSessionId !== undefined && run.parentSessionId === deps.parentSessionId;
}

/** workspace transcript The list: world Then, let him go, and let him not go. */
export async function listWorkspaceNodesFrom(
  deps: WorkflowWorkspaceReadDeps,
  runId: string,
): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined> {
  if (!supportsWorkspaceReads(deps.journal)) return undefined;
  if (!authorizeRun(deps, runId)) return undefined;
  return deps.journal.listWorldNodes(runId).map(toWorkspaceNode);
}

function toWorkspaceNode(row: DwfWorldNodeRow): DynamicWorkflowRunWorkspaceNode {
  const summary = summaryOf(row);
  return {
    siteId: row.siteId,
    ordinal: row.ordinal,
    kind: row.kind === "world-run" ? "world-run" : "world-read",
    ...(row.input === undefined
      ? {}
      : {
          op: row.input.op,
          args: row.input.args,
          ...(row.input.truncated === true ? { inputTruncated: true as const } : {}),
        }),
    status: row.status,
    ...(row.error === undefined ? {} : { error: toRunError(row.error) }),
    ...(summary === undefined ? {} : { summary }),
    createdAt: row.timeCreated,
    updatedAt: row.timeUpdated,
  };
}

/** The storage layer is well counted in the storage → Port shape; there is only a line of successful settlement (with original text). */
function summaryOf(row: DwfWorldNodeRow): DynamicWorkflowRunWorkspaceNodeSummary | undefined {
  if (row.status !== "completed" || row.resultBytes === undefined) return undefined;
  return {
    resultBytes: row.resultBytes,
    ...(row.resultCount === undefined ? {} : { resultCount: row.resultCount }),
    ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
    ...(row.stdoutBytes === undefined ? {} : { stdoutBytes: row.stdoutBytes }),
    ...(row.stderrBytes === undefined ? {} : { stderrBytes: row.stderrBytes }),
  };
}

/** journal of `WorkflowErrorJson` → The port code + message (The remaining fields are not out of the port; message The end). */
function toRunError(error: { code: string; message: string }): DynamicWorkflowRunError {
  const message =
    error.message.length > ERROR_MESSAGE_MAX_CHARS
      ? `${error.message.slice(0, ERROR_MESSAGE_MAX_CHARS - 1)}…`
      : error.message;
  return { code: error.code, message };
}

/** A point of the text, by `query.maxBytes` The shape is limited. */
export async function readWorkspaceNodeResultFrom(
  deps: WorkflowWorkspaceReadDeps,
  runId: string,
  siteId: string,
  ordinal: number,
  query: DynamicWorkflowRunWorkspaceNodeResultQuery,
): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined> {
  if (!authorizeRun(deps, runId)) return undefined;
  const node = deps.journal.getNode(runId, siteId, ordinal);
  if (node === undefined) return undefined;
  if (node.kind !== "world-read" && node.kind !== "world-run") return undefined;
  return toNodeResult(node, query.maxBytes);
}

function toNodeResult(node: NodeRecord, maxBytes: number): DynamicWorkflowRunWorkspaceNodeResult {
  if (node.status === "failed") {
    return {
      status: "failed",
      ...(node.error === undefined ? {} : { error: toRunError(node.error) }),
      truncated: false,
      totalBytes: 0,
    };
  }
  if (node.status !== "completed" || !("result" in node)) {
    return { status: node.status, truncated: false, totalBytes: 0 };
  }
  const bounded = boundWorkspaceResult(node.result, maxBytes);
  return {
    status: "completed",
    result: bounded.result,
    truncated: bounded.truncated,
    totalBytes: bounded.totalBytes,
  };
}

// ── The shape is limited ──────────────────────────────────────────────────────────────
// The engine side `WORLD_READ_CAPS` the policy is “flowing is rejecting, never cutting after adding a sign point.” — that is the scripture,
// Partial grep results would cause scripts to make incorrect decisions; cards require inspecting the first hundred lines.
// Cut and**explained**Closed by (`truncated` + `totalBytes`)It’s much more useful than a “not read too much”.

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Cut the characters ≤ maxBytes one UTF-8 The bits are not represented in the middle. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const bytes = Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes));
  // Remove the incomplete multi-bit sequence of the back: decode We will replace it U+FFFD, We prefer to have less of one character.
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1]! & 0b1100_0000) === 0b1000_0000) end -= 1;
  if (end > 0 && (bytes[end - 1]! & 0b1100_0000) === 0b1100_0000) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * The form is defined by the original form:
 * - The character ( read / diff / status): and cut;
 * - The number ( glob / grep / changedFiles / log): It is unlikely to end;
 * - `world.run` of `{exitCode, stdout, stderr}`: exitCode The two routes export half of the budget;
 * - Other: after sequencing not exceeding the original, exceeding degradation to the end of JSON Text (the form is no longer guaranteed).
 */
function boundWorkspaceResult(
  result: unknown,
  maxBytes: number,
): { result: unknown; truncated: boolean; totalBytes: number } {
  const serialized = JSON.stringify(result) ?? "null";
  const totalBytes = utf8ByteLength(serialized);
  if (totalBytes <= maxBytes) return { result, truncated: false, totalBytes };

  if (typeof result === "string") {
    return { result: truncateUtf8(result, maxBytes), truncated: true, totalBytes };
  }
  if (Array.isArray(result)) {
    const kept: unknown[] = [];
    let used = 2; // The number
    for (const item of result) {
      const itemBytes = utf8ByteLength(JSON.stringify(item) ?? "null") + 1;
      if (used + itemBytes > maxBytes) break;
      kept.push(item);
      used += itemBytes;
    }
    return { result: kept, truncated: true, totalBytes };
  }
  if (isRunResult(result)) {
    const overhead = utf8ByteLength(JSON.stringify({ ...result, stdout: "", stderr: "" }));
    const budget = Math.max(0, maxBytes - overhead);
    const stderrWant = utf8ByteLength(result.stderr);
    const stdoutWant = utf8ByteLength(result.stdout);
    // Each part; the way with the unfinished salary is given to the other way.
    const stderrBudget = Math.min(stderrWant, Math.max(budget >> 1, budget - stdoutWant));
    const stdoutBudget = Math.max(0, budget - stderrBudget);
    return {
      result: {
        ...result,
        stdout: truncateUtf8(result.stdout, stdoutBudget),
        stderr: truncateUtf8(result.stderr, stderrBudget),
      },
      truncated: true,
      totalBytes,
    };
  }
  return { result: truncateUtf8(serialized, maxBytes), truncated: true, totalBytes };
}

function isRunResult(
  value: unknown,
): value is { exitCode: number; stdout: string; stderr: string } & Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  return (
    typeof fields.exitCode === "number" &&
    typeof fields.stdout === "string" &&
    typeof fields.stderr === "string"
  );
}
