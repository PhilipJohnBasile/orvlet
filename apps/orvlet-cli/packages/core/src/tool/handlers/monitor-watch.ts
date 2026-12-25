// Monitor watcher (specs/monitor-tool.md): tails the output files of one background command, keeps
// only complete new lines, and turns them into task notifications at a bounded rate. It owns no
// process: the command belongs to the execution port, and the watcher only reads its files.
import { open } from "node:fs/promises";
import { MONITOR_MATCH_TIMEOUT_MS, MonitorPatternMatcher, type LineMatch } from "./monitor-matcher.js";

export const MONITOR_POLL_INTERVAL_MS = 250;
/** At most one line notification per interval; an `until` match is sent at once. */
export const MONITOR_NOTIFY_INTERVAL_MS = 2_000;
export const MONITOR_LINES_PER_NOTIFICATION = 20;
export const MONITOR_LINE_MAX_CHARS = 500;
/** Characters of a line that `filter` and `until` are tested against. */
export const MONITOR_MATCH_MAX_CHARS = 4_096;
/** Output read per file per poll; more than this is skipped and reported, never buffered. */
export const MONITOR_READ_MAX_BYTES = 256 * 1024;
/** Monitors running at once in one runtime. */
export const MONITOR_MAX_ACTIVE = 10;

export type MonitorStopReason = "matched" | "limit" | "timeout" | "task_finished" | "cancelled" | "slow_pattern";

export const MONITOR_PATTERN_MAX_CHARS = 300;
const MONITOR_MAX_UNBOUNDED_QUANTIFIERS = 2;

/**
 * Refuses patterns that can backtrack catastrophically in the agent process: backreferences, an
 * unbounded quantifier on a group that itself repeats or alternates (`(a+)+`, `(a|aa)*`), more than
 * two unbounded quantifiers, and very long patterns. Returns the reason, or null when it is safe.
 */
export function checkMonitorPattern(pattern: string): string | null {
  if (pattern.length > MONITOR_PATTERN_MAX_CHARS) return `it is longer than ${MONITOR_PATTERN_MAX_CHARS} characters`;
  if (/\\[1-9]|\\k</u.test(pattern)) return "backreferences are not supported";
  const stack: Array<{ repeats: boolean; alternates: boolean }> = [{ repeats: false, alternates: false }];
  let unbounded = 0;
  let inClass = false;
  // "bounded": a fixed repetition count above one ({2}, {1,30}); "optional": ? or {0,1}.
  const quantifierAt = (index: number): "unbounded" | "bounded" | "optional" | null => {
    const next = pattern[index];
    if (next === "*" || next === "+") return "unbounded";
    if (next === "?") return "optional";
    if (next === "{") {
      const brace = /^\{(\d+)(,(\d*))?\}/u.exec(pattern.slice(index));
      if (!brace) return null;
      if (brace[2] !== undefined && brace[3] === "") return "unbounded";
      const max = brace[3] !== undefined ? Number(brace[3]) : Number(brace[1]);
      return max > 1 ? "bounded" : "optional";
    }
    return null;
  };
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\") {
      index += 1;
      if (quantifierAt(index + 1) === "unbounded") {
        unbounded += 1;
        stack.at(-1)!.repeats = true;
      }
      continue;
    }
    if (inClass) {
      if (char === "]") {
        inClass = false;
        if (quantifierAt(index + 1) === "unbounded") {
          unbounded += 1;
          stack.at(-1)!.repeats = true;
        }
      }
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      stack.push({ repeats: false, alternates: false });
      continue;
    }
    if (char === "|") {
      stack.at(-1)!.alternates = true;
      continue;
    }
    if (char === ")") {
      const group = stack.length > 1 ? stack.pop()! : { repeats: false, alternates: false };
      const quantifier = quantifierAt(index + 1);
      // A group repeated more than once (unbounded or {n,m}) must not itself repeat or alternate:
      // (a+)+, (a|aa){1,60} and (.*){12} all backtrack exponentially.
      if ((quantifier === "unbounded" || quantifier === "bounded") && (group.repeats || group.alternates)) {
        return "a repeated group contains a repetition or an alternative, which can take exponential time";
      }
      if (quantifier === "unbounded") unbounded += 1;
      if (group.repeats || quantifier === "unbounded") stack.at(-1)!.repeats = true;
      continue;
    }
    if (char !== "*" && char !== "+" && char !== "?" && char !== "{" && quantifierAt(index + 1) === "unbounded") {
      unbounded += 1;
      stack.at(-1)!.repeats = true;
    }
  }
  if (unbounded > MONITOR_MAX_UNBOUNDED_QUANTIFIERS) {
    return `it has more than ${MONITOR_MAX_UNBOUNDED_QUANTIFIERS} unbounded repetitions (*, +, {n,})`;
  }
  return null;
}

export interface MonitorTaskState {
  status: "running" | "finished";
  /** Output files of the command (stdout and, when separate, stderr). */
  files: readonly string[];
}

export interface MonitorWatchOptions {
  monitorId: string;
  taskId: string;
  filter?: RegExp;
  until?: RegExp;
  maxLines: number;
  timeoutMs: number;
  /** Byte offset per file where watching starts (the end of the output that existed before). */
  startOffsets: ReadonlyMap<string, number>;
  readTask: () => Promise<MonitorTaskState>;
  notify: (text: string) => void;
  now?: () => number;
  pollIntervalMs?: number;
  notifyIntervalMs?: number;
  /** Test seam for MONITOR_MATCH_TIMEOUT_MS. */
  matchTimeoutMs?: number;
}

export interface MonitorHandle {
  readonly monitorId: string;
  readonly done: Promise<MonitorStopReason>;
  stop(): void;
}

interface FileCursor {
  offset: number;
  partial: string;
}

export function escapeMonitorXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clipLine(line: string): string {
  return line.length > MONITOR_LINE_MAX_CHARS ? `${line.slice(0, MONITOR_LINE_MAX_CHARS)}…` : line;
}

export function formatMonitorNotification(input: {
  monitorId: string;
  taskId: string;
  event: "lines" | MonitorStopReason;
  lines: readonly string[];
  omitted: number;
  skippedBytes: number;
  matchedLine?: string;
}): string {
  const out = [
    "<monitor-event>",
    `  <monitor-id>${escapeMonitorXml(input.monitorId)}</monitor-id>`,
    `  <task-id>${escapeMonitorXml(input.taskId)}</task-id>`,
    `  <event>${input.event}</event>`,
  ];
  if (input.lines.length > 0) {
    out.push("  <lines>", ...input.lines.map((line) => escapeMonitorXml(clipLine(line))), "  </lines>");
  }
  if (input.matchedLine !== undefined) {
    out.push(`  <matched-line>${escapeMonitorXml(clipLine(input.matchedLine))}</matched-line>`);
  }
  const notes: string[] = [];
  if (input.omitted > 0) notes.push(`${input.omitted} more matching line(s) were not listed.`);
  if (input.skippedBytes > 0) {
    notes.push(`${Math.round(input.skippedBytes / 1024)} KB of output arrived too fast and was skipped; use TaskOutput to read it.`);
  }
  switch (input.event) {
    case "matched":
      notes.push("A line matched the until pattern. The monitor stopped; the command keeps running.");
      break;
    case "limit":
      notes.push("The monitor reached its line limit and stopped; the command keeps running.");
      break;
    case "timeout":
      notes.push("The monitor reached its time limit and stopped; the command keeps running.");
      break;
    case "slow_pattern":
      notes.push(
        `Matching the pattern took longer than ${MONITOR_MATCH_TIMEOUT_MS / 1000} s on this output, so the monitor stopped; the command keeps running. Use a simpler pattern.`,
      );
      break;
    case "task_finished":
      notes.push("The command finished, so the monitor stopped. Its completion notification follows.");
      break;
    default:
      break;
  }
  if (notes.length > 0) out.push(`  <note>${escapeMonitorXml(notes.join(" "))}</note>`);
  out.push("</monitor-event>");
  return out.join("\n");
}

async function readNew(path: string, cursor: FileCursor): Promise<{ text: string; skipped: number }> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return { text: "", skipped: 0 };
  }
  try {
    const { size } = await handle.stat();
    if (size < cursor.offset) {
      // The file was truncated or replaced: start over from its beginning.
      cursor.offset = 0;
      cursor.partial = "";
    }
    const available = size - cursor.offset;
    if (available <= 0) return { text: "", skipped: 0 };
    const skipped = Math.max(0, available - MONITOR_READ_MAX_BYTES);
    if (skipped > 0) cursor.partial = "";
    const start = cursor.offset + skipped;
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    cursor.offset = start + bytesRead;
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), skipped };
  } finally {
    await handle.close();
  }
}

/** Starts watching; the returned handle resolves `done` with the reason the monitor stopped. */
export function startMonitorWatch(options: MonitorWatchOptions): MonitorHandle {
  const now = options.now ?? (() => Date.now());
  const pollMs = options.pollIntervalMs ?? MONITOR_POLL_INTERVAL_MS;
  const notifyMs = options.notifyIntervalMs ?? MONITOR_NOTIFY_INTERVAL_MS;
  const startedAt = now();
  const cursors = new Map<string, FileCursor>();
  let pending: string[] = [];
  let omitted = 0;
  let skippedBytes = 0;
  let reported = 0;
  let lastNotifiedAt = Number.NEGATIVE_INFINITY;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone: (reason: MonitorStopReason) => void = () => undefined;
  const done = new Promise<MonitorStopReason>((resolve) => {
    resolveDone = resolve;
  });

  const flush = (event: "lines" | MonitorStopReason, matchedLine?: string) => {
    if (event === "lines" && pending.length === 0 && skippedBytes === 0) return;
    options.notify(
      formatMonitorNotification({
        monitorId: options.monitorId,
        taskId: options.taskId,
        event,
        lines: pending,
        omitted,
        skippedBytes,
        ...(matchedLine !== undefined ? { matchedLine } : {}),
      }),
    );
    reported += pending.length;
    pending = [];
    omitted = 0;
    skippedBytes = 0;
    lastNotifiedAt = now();
  };

  const finish = (reason: MonitorStopReason, matchedLine?: string) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    void matcher.close();
    if (reason !== "cancelled") flush(reason, matchedLine);
    resolveDone(reason);
  };

  // Patterns run in a worker thread with a hard time limit (monitor-matcher.ts).
  const matcher = new MonitorPatternMatcher(options.filter, options.until, options.matchTimeoutMs);
  const accept = (line: string, match: LineMatch): "matched" | "limit" | undefined => {
    const text = line.replace(/\r$/, "");
    if (match.pass) {
      if (reported + pending.length < options.maxLines) {
        if (pending.length < MONITOR_LINES_PER_NOTIFICATION) pending.push(text);
        else omitted += 1;
      }
    }
    if (match.until) return "matched";
    if (reported + pending.length + omitted >= options.maxLines) return "limit";
    return undefined;
  };
  // Patterns are tested on a bounded prefix of each line.
  const probeOf = (line: string) => line.replace(/\r$/, "").slice(0, MONITOR_MATCH_MAX_CHARS);

  const poll = async () => {
    if (stopped) return;
    let task: MonitorTaskState;
    try {
      task = await options.readTask();
    } catch {
      task = { status: "finished", files: [] };
    }
    for (const file of task.files) {
      let cursor = cursors.get(file);
      if (!cursor) {
        cursor = { offset: options.startOffsets.get(file) ?? 0, partial: "" };
        cursors.set(file, cursor);
      }
      const chunk = await readNew(file, cursor);
      skippedBytes += chunk.skipped;
      if (!chunk.text) continue;
      const parts = (cursor.partial + chunk.text).split("\n");
      cursor.partial = parts.pop() ?? "";
      const matches = await matcher.match(parts.map(probeOf));
      if (stopped) return;
      if (matches === "timeout") return finish("slow_pattern");
      for (const [index, line] of parts.entries()) {
        const outcome = accept(line, matches[index]!);
        if (outcome === "matched") return finish("matched", line.replace(/\r$/, ""));
        if (outcome === "limit") return finish("limit");
      }
    }
    if (task.status === "finished") {
      // The last line of a finished command may have no newline.
      for (const cursor of cursors.values()) {
        if (!cursor.partial) continue;
        const line = cursor.partial;
        cursor.partial = "";
        const matches = await matcher.match([probeOf(line)]);
        if (matches === "timeout") return finish("slow_pattern");
        const outcome = accept(line, matches[0]!);
        if (outcome === "matched") return finish("matched", line);
      }
      return finish("task_finished");
    }
    if (now() - startedAt >= options.timeoutMs) return finish("timeout");
    if (pending.length > 0 && now() - lastNotifiedAt >= notifyMs) flush("lines");
    timer = setTimeout(() => void poll(), pollMs);
    timer.unref?.();
  };

  timer = setTimeout(() => void poll(), 0);
  timer.unref?.();
  return {
    monitorId: options.monitorId,
    done,
    stop: () => finish("cancelled"),
  };
}

/**
 * Finds the first line of existing output that matches `until`, in the last 256 KiB of each file.
 * "slow" when the pattern took longer than the time limit (tested in a worker, like live lines).
 */
export async function findExistingMatch(
  files: readonly string[],
  until: RegExp,
  timeoutMs?: number,
): Promise<string | undefined | "slow"> {
  const matcher = new MonitorPatternMatcher(undefined, until, timeoutMs);
  try {
    for (const file of files) {
      const cursor: FileCursor = { offset: 0, partial: "" };
      let handle;
      try {
        handle = await open(file, "r");
        const { size } = await handle.stat();
        cursor.offset = Math.max(0, size - MONITOR_READ_MAX_BYTES);
      } catch {
        continue;
      } finally {
        await handle?.close();
      }
      const chunk = await readNew(file, cursor);
      const lines = chunk.text.split("\n").map((line) => line.replace(/\r$/, ""));
      const matches = await matcher.match(lines.map((line) => line.slice(0, MONITOR_MATCH_MAX_CHARS)));
      if (matches === "timeout") return "slow";
      const index = matches.findIndex((match) => match.until);
      if (index >= 0) return lines[index];
    }
    return undefined;
  } finally {
    await matcher.close();
  }
}

export async function currentFileSize(path: string): Promise<number> {
  try {
    const handle = await open(path, "r");
    try {
      return (await handle.stat()).size;
    } finally {
      await handle.close();
    }
  } catch {
    return 0;
  }
}
