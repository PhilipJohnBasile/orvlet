// Runtime side of design-first mode (specs/design-first-mode.md). The outline is read through the
// file-system port at each user turn's start; after each tool step the real file changes are compared
// with it. Deviations are reported to the user (a `design` review-loop notice) and to the model (a
// `design_deviation` reminder). Nothing here blocks a tool or changes a permission decision.
import { isAbsolute, resolve } from "node:path";
import { isFileSystemPortError, type TraceContext } from "@orvlet/contracts";
import { isRuntimeAttachmentEntry, systemReminderAttachmentEntry, type RuntimeMessageEntry } from "../agent/message-history.js";
import type { ToolExecutionResult } from "../runtime/deps.js";
import type { AgentRuntimeInternal } from "../runtime/internal.js";
import { getFileMutationCheckpointCandidate, getMultiFileMutationCheckpointCandidates } from "../runtime/helpers/rewind.js";
import { commitTurnRequestEntries } from "../runtime/methods/turn-output-token-continuation.js";
import type { RegularTurnLoopState } from "../runtime/methods/turn-loop-state.js";
import { emitReviewLoopResult } from "../runtime/task-routing.js";
import { describeDeviation, detectDeviations, projectRelativePath, type DesignDeviation, type FileChange } from "./deviations.js";
import { parseOutline, type DesignOutline } from "./outline.js";

export const DESIGN_OUTLINE_SOURCE = "design_outline";
export const DESIGN_DEVIATION_SOURCE = "design_deviation";
const OUTLINE_MAX_BYTES = 256 * 1024;
const MAX_LISTED_DEVIATIONS = 20;

interface DesignState {
  outline?: DesignOutline;
  outlinePath: string;
  reported: Set<string>;
}

const states = new WeakMap<AgentRuntimeInternal, DesignState>();

function isConstrained(runtime: AgentRuntimeInternal): string | undefined {
  const path = runtime.config.designOutlinePath?.trim();
  if (!path || runtime.config.subagentContext || runtime.config.workflowActor) return undefined;
  return path;
}

export function renderOutlineReminder(outline: DesignOutline, outlinePath: string): string {
  const lines = [
    `The user locked a design outline (${outlinePath}). Implement only inside it: edit only the files listed for a module, add no public interface it does not declare, and keep declared signatures exactly. Do not edit the outline.`,
    "If the work needs something outside the outline, stop and ask the user instead of deviating; the runtime reports every deviation to the user, who decides.",
    "",
  ];
  for (const module of outline.modules) {
    lines.push(`Module ${module.name}`, `  Files: ${module.files.join(", ")}`);
    if (module.actors.length > 0) lines.push(`  Actors: ${module.actors.join(", ")}`);
    for (const entry of module.interfaces) lines.push(`  Interface: ${entry.name}${entry.signature ? ` — ${entry.signature}` : ""}`);
  }
  return lines.join("\n");
}

/** Reads the outline for this turn; returns the reminder entry to add, or undefined. */
export async function designOutlineEntryForTurn(
  runtime: AgentRuntimeInternal,
  entries: readonly RuntimeMessageEntry[],
  notice: { state: Pick<RegularTurnLoopState, "events">; traceContext: TraceContext },
): Promise<RuntimeMessageEntry | undefined> {
  const configured = isConstrained(runtime);
  if (!configured || !runtime.fileSystemPort) return undefined;
  const root = runtime.config.workingDirectory ?? runtime.workspaceRoot;
  const absolute = isAbsolute(configured) ? configured : resolve(root, configured);
  const outlinePath = projectRelativePath(root, absolute);
  const state: DesignState = states.get(runtime) ?? { outlinePath, reported: new Set() };
  state.outlinePath = outlinePath;
  states.set(runtime, state);
  let failure: string | undefined;
  try {
    const read = await runtime.fileSystemPort.readTextFile({ path: absolute, maxBytes: OUTLINE_MAX_BYTES });
    const parsed = parseOutline(absolute, read.content);
    if (parsed.ok) state.outline = parsed.outline;
    else failure = parsed.error;
  } catch (error) {
    failure = isFileSystemPortError(error) && error.code === "not_found" ? `The design outline ${outlinePath} was not found.` : `The design outline ${outlinePath} could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (failure || !state.outline) {
    state.outline = undefined;
    await emitReviewLoopResult(runtime, notice.state, { kind: "design", outcome: "failed", summary: `Design-first mode is off for this turn: ${failure}` }, notice.traceContext);
    return undefined;
  }
  const body = renderOutlineReminder(state.outline, outlinePath);
  for (let position = entries.length - 1; position >= 0; position -= 1) {
    const entry = entries[position]!;
    if (isRuntimeAttachmentEntry(entry) && entry.metadata.source === DESIGN_OUTLINE_SOURCE) {
      if (entry.content === body) return undefined;
      break;
    }
  }
  return systemReminderAttachmentEntry(DESIGN_OUTLINE_SOURCE, body);
}

async function changesOf(runtime: AgentRuntimeInternal, result: ToolExecutionResult): Promise<FileChange[]> {
  if (!result.success) return [];
  const single = getFileMutationCheckpointCandidate(result.output);
  const candidates = getMultiFileMutationCheckpointCandidates(result.output) ?? (single ? [single] : []);
  const changes: FileChange[] = [];
  for (const candidate of candidates) {
    let after: string | null | undefined = candidate.deletedAfter ? null : candidate.content;
    if (after === undefined && runtime.fileSystemPort) {
      try {
        after = (await runtime.fileSystemPort.readTextFile({ path: candidate.filePath, maxBytes: OUTLINE_MAX_BYTES * 8 })).content;
      } catch (error) {
        runtime.logger?.warn("Design outline could not read a changed file", { event: "design_outline.read_failed", module: "core.runtime", status: "failed", error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (after !== undefined) changes.push({ filePath: candidate.filePath, before: candidate.originalFile, after });
  }
  return changes;
}

export function renderDeviationReminder(deviations: readonly DesignDeviation[]): string {
  return [
    "The runtime compared your file changes with the user's locked design outline and found deviations:",
    ...deviations.slice(0, MAX_LISTED_DEVIATIONS).map((deviation) => `- ${describeDeviation(deviation)}`),
    ...(deviations.length > MAX_LISTED_DEVIATIONS ? [`- ...and ${deviations.length - MAX_LISTED_DEVIATIONS} more`] : []),
    "The user has been shown the same list and decides. Do not revert or hide these on your own, and do not make further changes outside the outline: tell the user what deviates and why, then continue only as they direct.",
  ].join("\n");
}

/** After a step's tool results: reports new deviations once. Never throws into the turn. */
export async function reportDesignDeviations(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  results: readonly ToolExecutionResult[],
): Promise<void> {
  const design = isConstrained(runtime) ? states.get(runtime) : undefined;
  if (!design?.outline) return;
  const root = runtime.config.workingDirectory ?? runtime.workspaceRoot;
  const changes = (await Promise.all(results.map((result) => changesOf(runtime, result)))).flat();
  if (changes.length === 0) return;
  const fresh = detectDeviations({ outline: design.outline, outlinePath: design.outlinePath, workspaceRoot: root, changes }).filter((deviation) => {
    if (design.reported.has(deviation.key)) return false;
    design.reported.add(deviation.key);
    return true;
  });
  if (fresh.length === 0) return;
  const lines = fresh.slice(0, MAX_LISTED_DEVIATIONS).map(describeDeviation);
  await emitReviewLoopResult(runtime, state, { kind: "design", outcome: "concern", summary: `Design outline deviations (you decide):\n${lines.join("\n")}` }, state.turnTraceContext);
  commitTurnRequestEntries(runtime, state.turnRequestState, [systemReminderAttachmentEntry(DESIGN_DEVIATION_SOURCE, renderDeviationReminder(fresh))]);
}
