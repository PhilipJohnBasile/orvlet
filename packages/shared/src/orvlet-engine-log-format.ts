/**
 * Formatting of Orvlet Engine log entries (specs/orvlet-engine.md, "Engine log" and "Live log
 * stream"), shared by `orvlet engine logs` and Settings → Model library → Engine. Pure: no I/O.
 * Log entries hold metadata only, so nothing formatted here can contain a prompt, answer or key.
 */
import { orvletEngineLogEntrySchema, type OrvletEngineLogEntry } from "@orvlet/shared/orvlet-engine-monitor";

type Fields = OrvletEngineLogEntry["fields"];

/** Parses one line of `engine.log`; null for a line that is not a valid entry. */
export function parseEngineLogLine(line: string): OrvletEngineLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = orvletEngineLogEntrySchema.safeParse(JSON.parse(trimmed));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** "12:03:04.123" from an ISO time, or the time as written. */
export function engineLogClock(time: string): string {
  return /T(\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)/u.exec(time)?.[1] ?? time;
}

function numberField(fields: Fields, key: string): number | undefined {
  const value = fields[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function textField(fields: Fields, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" && value ? value : undefined;
}

function milliseconds(value: number): string {
  return value >= 1_000 ? `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)} s` : `${Math.round(value)} ms`;
}

function rate(value: number): string {
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} tok/s`;
}

/**
 * A `request` entry as one stats line: route, model, status and outcome, prompt tokens (cached),
 * output tokens, time to first token, generation rate, queue time and duration.
 */
export function engineRequestStatsText(entry: OrvletEngineLogEntry): string {
  const fields = entry.fields;
  const parts: string[] = [];
  const method = textField(fields, "method");
  const route = textField(fields, "route");
  parts.push([method, route].filter(Boolean).join(" ") || "request");
  const model = textField(fields, "model");
  if (model) parts.push(model);
  const status = numberField(fields, "status");
  const outcome = textField(fields, "outcome");
  parts.push([status !== undefined ? String(status) : undefined, outcome, textField(fields, "errorCode")].filter(Boolean).join(" "));
  const prompt = numberField(fields, "promptTokens");
  const cached = numberField(fields, "cachedPromptTokens");
  const output = numberField(fields, "outputTokens");
  if (prompt !== undefined) {
    parts.push(`prompt ${prompt}${cached ? ` (${cached} cached)` : ""}${output !== undefined ? ` → ${output} out` : ""}`);
  } else if (output !== undefined) {
    parts.push(`${output} out`);
  }
  const shifts = numberField(fields, "contextShifts");
  const truncated = numberField(fields, "truncatedPromptTokens");
  if (shifts || truncated) {
    parts.push(`context trimmed${shifts ? `: ${shifts} shift${shifts === 1 ? "" : "s"}` : ""}${truncated ? `${shifts ? "," : ":"} ${truncated} prompt tokens cut` : ""}`);
  }
  const ttft = numberField(fields, "ttftMs");
  if (ttft !== undefined) parts.push(`first token ${milliseconds(ttft)}`);
  const tokensPerSecond = numberField(fields, "tokensPerSecond");
  if (tokensPerSecond !== undefined) parts.push(rate(tokensPerSecond));
  const queue = numberField(fields, "queueMs");
  if (queue !== undefined && queue >= 1) parts.push(`queued ${milliseconds(queue)}`);
  const duration = numberField(fields, "durationMs");
  if (duration !== undefined) parts.push(`total ${milliseconds(duration)}`);
  return parts.filter(Boolean).join(" · ");
}

/**
 * One entry as a line: "12:03:04.123 info request route=/v1/chat/completions status=200 …", or with
 * `stats`, a `request` entry as its stats line ("12:03:04.123 info request POST /v1/… · …").
 */
export function formatEngineLogEntry(entry: OrvletEngineLogEntry, options: { stats?: boolean } = {}): string {
  const head = `${engineLogClock(entry.time)} ${entry.level} ${entry.event}`;
  if (options.stats && entry.event === "request") return `${head} ${engineRequestStatsText(entry)}`;
  const fields = Object.entries(entry.fields)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  return fields ? `${head} ${fields}` : head;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Running totals of the `request` entries printed so far, for `orvlet engine logs --stats`. */
export class EngineLogStatsSummary {
  private readonly firstTokens: number[] = [];
  private readonly rates: number[] = [];
  private requests = 0;
  private failed = 0;
  private outputTokens = 0;

  add(entry: OrvletEngineLogEntry): void {
    if (entry.event !== "request") return;
    this.requests += 1;
    if (entry.fields.outcome === "failed") this.failed += 1;
    this.outputTokens += numberField(entry.fields, "outputTokens") ?? 0;
    const ttft = numberField(entry.fields, "ttftMs");
    if (ttft !== undefined) this.firstTokens.push(ttft);
    const tokensPerSecond = numberField(entry.fields, "tokensPerSecond");
    if (tokensPerSecond !== undefined) this.rates.push(tokensPerSecond);
  }

  get count(): number {
    return this.requests;
  }

  /** "requests 12 (1 failed) · 3,401 tokens out · median first token 118 ms · median 41.2 tok/s". */
  text(): string {
    const firstToken = median(this.firstTokens);
    const tokensPerSecond = median(this.rates);
    return [
      `requests ${this.requests}${this.failed ? ` (${this.failed} failed)` : ""}`,
      `${this.outputTokens} tokens out`,
      firstToken !== undefined ? `median first token ${milliseconds(firstToken)}` : undefined,
      tokensPerSecond !== undefined ? `median ${rate(tokensPerSecond)}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  }
}
