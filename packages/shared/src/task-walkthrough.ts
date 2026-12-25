// Evidence-based task walkthrough (specs/task-walkthrough.md): built from the recorded tool events
// of a task's persisted messages, never from a model. Pure: the Host reads the snapshot and calls
// buildTaskWalkthrough; the UI renders the result.
import { buildCodeMapPacketUse, type CodeMapPacketUse } from "./code-map-packet-use.js";
import { computeLineChangeStat } from "./lineChangeStat.js";
import type {
  OrvletPersistedMessage,
  OrvletPersistedToolCall,
  OrvletTaskChangeSummary,
  OrvletTaskChangedFileSummary,
} from "./orvlet-task-types-core.js";
import {
  extractWalkthroughClaims,
  inferWalkthroughOutcome,
  parseWalkthroughExitCode,
  pipedWalkthroughTags,
  tagWalkthroughCommand,
  WALKTHROUGH_TAGS,
  type WalkthroughTag,
} from "./task-walkthrough-patterns.js";

export * from "./task-walkthrough-patterns.js";

export type TaskWalkthroughScope = "last-turn" | "task";
export type WalkthroughCommandStatus = "passed" | "failed" | "interrupted" | "running" | "background";
export type WalkthroughCheckStatus = "passed" | "failed" | "unknown" | "not-run";
/** Outcome of a tagged command as evidence for its checks. */
export type WalkthroughCheckOutcome = "passed" | "failed" | "unknown";
export type WalkthroughClaimVerdict = "verified" | "contradicted" | "no-evidence";

export interface WalkthroughCommand {
  /** Position among all tool calls of the scope, starting at 1. */
  index: number;
  command: string;
  description?: string;
  status: WalkthroughCommandStatus;
  exitCode?: number;
  tags: WalkthroughTag[];
  /**
   * The check's outcome for tagged commands that finished. For a check piped into another command
   * (`npm test | tail`) the exit code is the pipe's, so the outcome comes from a known test or lint
   * summary in the recorded output, or is `unknown`.
   */
  outcome?: WalkthroughCheckOutcome;
  /** The check feeds a pipe: its own exit code was not recorded. */
  piped?: true;
}

export interface WalkthroughCheck {
  tag: WalkthroughTag;
  runs: number;
  passed: number;
  failed: number;
  /** Runs whose outcome is unknown (exit code hidden by a pipe and no known summary in the output). */
  unknown: number;
  /** The last run with a known outcome; `unknown` when every run's outcome is unknown. */
  last: WalkthroughCheckStatus;
}

export interface WalkthroughClaim {
  tag: WalkthroughTag;
  sentence: string;
  verdict: WalkthroughClaimVerdict;
  /** The command the verdict rests on (its `index`), when one ran. */
  commandIndex?: number;
}

export interface WalkthroughScreenshot {
  mimeType: string;
  /** Base64 image data; absent when the image was over the size limit or of another type. */
  data?: string;
  base64Bytes: number;
  source: "browser-turn-end" | "browser-tool";
}

export interface TaskWalkthrough {
  version: 1;
  taskId: string;
  scope: TaskWalkthroughScope;
  inProgress: boolean;
  generatedAt: number;
  turnCount: number;
  changes: OrvletTaskChangeSummary | null;
  commands: WalkthroughCommand[];
  checks: WalkthroughCheck[];
  claims: WalkthroughClaim[];
  screenshots: WalkthroughScreenshot[];
  toolCallCount: number;
  failedToolCallCount: number;
  /** CodeMap packets of the scope: offered, used and unused files and symbols (row 1713). */
  codeMapUse?: CodeMapPacketUse;
}

export const WALKTHROUGH_MAX_COMMAND_CHARS = 2_000;
export const WALKTHROUGH_MAX_SCREENSHOT_BASE64 = 400 * 1024;
const SCREENSHOT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const SHELL_TOOLS = new Set(["bash", "shell", "local_shell", "exec_command", "execute", "run_command", "terminal"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "write", "applypatch", "apply_patch", "notebookedit", "str_replace_editor"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolNameOf(tool: OrvletPersistedToolCall): string {
  return (tool.toolName ?? tool.kind ?? tool.title ?? "").trim();
}

function readString(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function displayOf(tool: OrvletPersistedToolCall): Record<string, unknown> | undefined {
  const raw = tool.raw;
  if (!isRecord(raw)) return undefined;
  const display = raw.display ?? (isRecord(raw.metadata) ? raw.metadata.display : undefined);
  return isRecord(display) ? display : undefined;
}

/** Index of the first message of the scope: after the last real user message for `last-turn`. */
export function selectWalkthroughScopeStart(
  messages: readonly OrvletPersistedMessage[],
  scope: TaskWalkthroughScope,
): number {
  if (scope === "task") return 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && !message.syntheticTimeline && message.content.trim()) return index;
  }
  return 0;
}

function commandStatus(tool: OrvletPersistedToolCall, inProgress: boolean): { status: WalkthroughCommandStatus; exitCode?: number } {
  const background = isRecord(tool.input) && tool.input.run_in_background === true;
  const structured = isRecord(tool.output) && typeof tool.output.exitCode === "number" ? tool.output.exitCode : undefined;
  const fromRaw = isRecord(tool.raw) && typeof tool.raw.exitCode === "number" ? tool.raw.exitCode : undefined;
  switch (tool.status) {
    case "completed": {
      const exitCode = structured ?? fromRaw ?? parseWalkthroughExitCode(tool.output) ?? 0;
      if (background && exitCode === 0) return { status: "background" };
      return exitCode === 0 ? { status: "passed", exitCode } : { status: "failed", exitCode };
    }
    case "failed": {
      const text = typeof tool.error === "string" ? tool.error : typeof tool.output === "string" ? tool.output : "";
      if (/Command was aborted before completion/u.test(text)) return { status: "interrupted" };
      const exitCode = structured ?? fromRaw ?? parseWalkthroughExitCode(text);
      return exitCode === undefined ? { status: "failed" } : { status: "failed", exitCode };
    }
    case "denied":
    case "stopped":
      return { status: "interrupted" };
    default:
      return { status: inProgress ? "running" : "interrupted" };
  }
}

interface FileAccumulator {
  path: string;
  added: number;
  removed: number;
  writeCount: number;
  lastTurnIndex: number;
}

/** Absolute paths a completed shell command was seen to change (deleted and reverted excluded). */
function shellDiscoveredPaths(tool: OrvletPersistedToolCall): string[] {
  if (tool.status !== "completed") return [];
  const display = displayOf(tool);
  const observations = isRecord(display) && isRecord(display.fileObservations) ? display.fileObservations : undefined;
  const discovered = observations && isRecord(observations.discovered) ? observations.discovered : undefined;
  if (!discovered || discovered.status !== "ok" || typeof discovered.root !== "string" || !Array.isArray(discovered.files)) return [];
  const root = discovered.root.replace(/\/+$/u, "");
  return discovered.files.flatMap((file) =>
    isRecord(file) && typeof file.path === "string" && (file.change === "added" || file.change === "modified" || file.change === "replaced")
      ? [`${root}/${file.path}`]
      : [],
  );
}

function editStat(tool: OrvletPersistedToolCall): { path: string; added: number; removed: number } | null {
  const display = displayOf(tool);
  if (display?.kind === "file_diff" && typeof display.filePath === "string") {
    const added = typeof display.additions === "number" ? display.additions : 0;
    const removed = typeof display.deletions === "number" ? display.deletions : 0;
    return { path: display.filePath, added, removed };
  }
  const input = tool.input;
  const path = readString(input, "file_path") ?? readString(input, "path") ?? readString(input, "notebook_path");
  if (!path || !isRecord(input)) return null;
  if (typeof input.content === "string") return { path, ...computeLineChangeStat(null, input.content) };
  if (typeof input.old_string === "string" && typeof input.new_string === "string") {
    return { path, ...computeLineChangeStat(input.old_string, input.new_string) };
  }
  if (Array.isArray(input.edits)) {
    let added = 0;
    let removed = 0;
    for (const edit of input.edits) {
      if (!isRecord(edit) || typeof edit.old_string !== "string" || typeof edit.new_string !== "string") continue;
      const stat = computeLineChangeStat(edit.old_string, edit.new_string);
      added += stat.added;
      removed += stat.removed;
    }
    return { path, added, removed };
  }
  return null;
}

function screenshotOf(tool: OrvletPersistedToolCall): WalkthroughScreenshot | null {
  const display = displayOf(tool);
  if (display?.kind !== "node_repl_images" || !Array.isArray(display.images)) return null;
  const image = display.images[display.images.length - 1];
  if (!isRecord(image) || typeof image.base64 !== "string" || typeof image.mimeType !== "string") return null;
  const source =
    display.source === "browser_turn_end" || readString(tool.input, "source") === "browser_turn_end"
      ? "browser-turn-end"
      : "browser-tool";
  const base64Bytes = image.base64.length;
  const keep = SCREENSHOT_TYPES.has(image.mimeType) && base64Bytes <= WALKTHROUGH_MAX_SCREENSHOT_BASE64;
  return { mimeType: image.mimeType, base64Bytes, source, ...(keep ? { data: image.base64 } : {}) };
}

/** Text of the last assistant message after its last tool call: the agent's final answer. */
export function finalAnswerText(messages: readonly OrvletPersistedMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "assistant" || message.syntheticTimeline) continue;
    const parts = message.parts;
    if (parts && parts.length > 0) {
      let lastTool = -1;
      parts.forEach((part, partIndex) => {
        if (part.type === "tool-call") lastTool = partIndex;
      });
      const text = parts
        .slice(lastTool + 1)
        .flatMap((part) => (part.type === "content" ? [part.content] : []))
        .join("\n")
        .trim();
      if (text) return text;
      continue;
    }
    if (message.content.trim()) return message.content;
  }
  return "";
}

function runsOf(commands: readonly WalkthroughCommand[], tag: WalkthroughTag): WalkthroughCommand[] {
  return commands.filter((command) => command.tags.includes(tag) && command.outcome !== undefined);
}

function summarizeChecks(commands: readonly WalkthroughCommand[]): WalkthroughCheck[] {
  return WALKTHROUGH_TAGS.map((tag) => {
    const runs = runsOf(commands, tag);
    const known = runs.filter((command) => command.outcome !== "unknown");
    const last = known[known.length - 1];
    return {
      tag,
      runs: runs.length,
      passed: runs.filter((command) => command.outcome === "passed").length,
      failed: runs.filter((command) => command.outcome === "failed").length,
      unknown: runs.length - known.length,
      last: last ? (last.outcome as "passed" | "failed") : runs.length > 0 ? "unknown" : "not-run",
    };
  });
}

/** Evidence outcome of a tagged, finished command (specs/task-walkthrough.md, "Tags"). */
function checkOutcome(
  command: string,
  status: WalkthroughCommandStatus,
  tool: OrvletPersistedToolCall,
): Pick<WalkthroughCommand, "outcome" | "piped"> {
  if (status === "running" || status === "background") return {};
  if (pipedWalkthroughTags(command).length > 0) {
    const text = [tool.output, tool.error].filter((value): value is string => typeof value === "string").join("\n");
    return { outcome: inferWalkthroughOutcome(text) ?? "unknown", piped: true };
  }
  return { outcome: status === "passed" ? "passed" : "failed" };
}

/** Verdict of each claim against the last command of the same tag (specs/task-walkthrough.md, "claims"). */
export function matchWalkthroughClaims(
  candidates: ReadonlyArray<{ tag: WalkthroughTag; sentence: string }>,
  commands: readonly WalkthroughCommand[],
): WalkthroughClaim[] {
  return candidates.map((candidate) => {
    const known = runsOf(commands, candidate.tag).filter((command) => command.outcome !== "unknown");
    const last = known[known.length - 1];
    if (!last) return { ...candidate, verdict: "no-evidence" };
    return {
      ...candidate,
      verdict: last.outcome === "passed" ? "verified" : "contradicted",
      commandIndex: last.index,
    };
  });
}

export interface BuildTaskWalkthroughInput {
  taskId: string;
  scope: TaskWalkthroughScope;
  messages: readonly OrvletPersistedMessage[];
  inProgress?: boolean;
  now?: number;
  /**
   * The task's scratch folder (specs/task-scratch.md, "Changes"): edits inside it are not counted as
   * changed files. Both the stored and the resolved (symlink-free) spelling may be given.
   */
  scratchDirs?: readonly string[];
}

function insideAny(path: string, dirs: readonly string[] | undefined): boolean {
  if (!dirs?.length) return false;
  return dirs.some((dir) => {
    const base = dir.replace(/\/+$/u, "");
    return base.length > 0 && (path === base || path.startsWith(`${base}/`));
  });
}

export function buildTaskWalkthrough(input: BuildTaskWalkthroughInput): TaskWalkthrough {
  const inProgress = input.inProgress === true;
  const scoped = input.messages.slice(selectWalkthroughScopeStart(input.messages, input.scope));
  const commands: WalkthroughCommand[] = [];
  const files = new Map<string, FileAccumulator>();
  const screenshots: WalkthroughScreenshot[] = [];
  let toolCallCount = 0;
  let failedToolCallCount = 0;
  let turnCount = 0;
  let turnIndex = 0;
  for (const message of scoped) {
    if (message.role === "user" && !message.syntheticTimeline && message.content.trim()) {
      turnCount += 1;
      turnIndex = message.turnIndex ?? turnCount;
    }
    for (const tool of message.tools ?? []) {
      toolCallCount += 1;
      if (tool.status === "failed") failedToolCallCount += 1;
      const name = toolNameOf(tool).toLowerCase();
      const command = readString(tool.input, "command") ?? readString(tool.input, "cmd");
      if (command && (SHELL_TOOLS.has(name) || tool.kind === "execute")) {
        const description = readString(tool.input, "description");
        const status = commandStatus(tool, inProgress);
        const tags = tagWalkthroughCommand(command);
        commands.push({
          index: toolCallCount,
          command: command.slice(0, WALKTHROUGH_MAX_COMMAND_CHARS),
          ...(description ? { description: description.slice(0, 200) } : {}),
          ...status,
          tags,
          ...(tags.length > 0 ? checkOutcome(command, status.status, tool) : {}),
        });
        // Files a shell command changed (specs/shell-command-diffs.md, "Automatic changed-file
        // discovery"): names only, so their line counts are unknown (0/0).
        for (const path of shellDiscoveredPaths(tool)) {
          const existing = files.get(path);
          files.set(path, {
            path,
            added: existing?.added ?? 0,
            removed: existing?.removed ?? 0,
            writeCount: (existing?.writeCount ?? 0) + 1,
            lastTurnIndex: message.turnIndex ?? turnIndex,
          });
        }
        continue;
      }
      if (EDIT_TOOLS.has(name) && tool.status === "completed") {
        const stat = editStat(tool);
        if (stat && !insideAny(stat.path, input.scratchDirs)) {
          const existing = files.get(stat.path);
          files.set(stat.path, {
            path: stat.path,
            added: (existing?.added ?? 0) + stat.added,
            removed: (existing?.removed ?? 0) + stat.removed,
            writeCount: (existing?.writeCount ?? 0) + 1,
            lastTurnIndex: message.turnIndex ?? turnIndex,
          });
        }
        continue;
      }
      const screenshot = screenshotOf(tool);
      if (screenshot) screenshots.push(screenshot);
    }
  }
  const finalShot =
    [...screenshots].reverse().find((shot) => shot.source === "browser-turn-end") ?? screenshots[screenshots.length - 1];
  const changedFiles: OrvletTaskChangedFileSummary[] = [...files.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  const changes: OrvletTaskChangeSummary | null =
    changedFiles.length === 0
      ? null
      : {
          fileCount: changedFiles.length,
          added: changedFiles.reduce((sum, file) => sum + file.added, 0),
          removed: changedFiles.reduce((sum, file) => sum + file.removed, 0),
          files: changedFiles,
        };
  const claims = inProgress ? [] : matchWalkthroughClaims(extractWalkthroughClaims(finalAnswerText(scoped)), commands);
  const codeMapUse = buildCodeMapPacketUse(scoped);
  return {
    version: 1,
    taskId: input.taskId,
    scope: input.scope,
    inProgress,
    generatedAt: input.now ?? Date.now(),
    turnCount: Math.max(turnCount, scoped.length > 0 ? 1 : 0),
    changes,
    commands,
    checks: summarizeChecks(commands),
    claims,
    screenshots: finalShot ? [finalShot] : [],
    toolCallCount,
    failedToolCallCount,
    ...(codeMapUse ? { codeMapUse } : {}),
  };
}

/** Claims whose verdict is not `verified`: shown on the collapsed card. */
export function unverifiedWalkthroughClaims(walkthrough: Pick<TaskWalkthrough, "claims">): WalkthroughClaim[] {
  return walkthrough.claims.filter((claim) => claim.verdict !== "verified");
}
