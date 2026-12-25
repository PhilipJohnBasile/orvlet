import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { OtherAgentId, OtherAgentModelUsage, OtherAgentScanResult, OtherAgentScanSource } from "./other-agent-usage.js";

/**
 * Reads other coding agents' local session histories, read-only (row 3117; specs/other-agent-usage.md).
 * No network, nothing is written, message text is never read into the result (only token counts, model
 * ids and recorded costs). Each agent's own home variable is honored.
 */

const MAX_FILES_PER_AGENT = 20_000;
const MAX_BYTES_PER_FILE = 512 * 1024 * 1024;

export interface OtherAgentScanOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Only usage at or after this time (ms since the epoch). Files last changed earlier are skipped. */
  sinceMs?: number | null;
  now?: () => number;
}

interface Totals {
  usage: Map<string, OtherAgentModelUsage>;
}

function add(totals: Totals, row: Omit<OtherAgentModelUsage, "requestCount"> & { requestCount?: number }): void {
  const key = `${row.agent}\u0000${row.providerId ?? ""}\u0000${row.modelId}`;
  const previous = totals.usage.get(key);
  const next: OtherAgentModelUsage = {
    agent: row.agent,
    ...(row.providerId ? { providerId: row.providerId } : {}),
    modelId: row.modelId,
    requestCount: (previous?.requestCount ?? 0) + (row.requestCount ?? 1),
    inputTokens: (previous?.inputTokens ?? 0) + row.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + row.outputTokens,
    cacheReadTokens: (previous?.cacheReadTokens ?? 0) + row.cacheReadTokens,
    cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + row.cacheWriteTokens,
    ...(row.reportedCostUsd !== undefined || previous?.reportedCostUsd !== undefined
      ? { reportedCostUsd: (previous?.reportedCostUsd ?? 0) + (row.reportedCostUsd ?? 0) }
      : {}),
  };
  totals.usage.set(key, next);
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const asRecord = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

async function* jsonLines(path: string): AsyncGenerator<Record<string, unknown>> {
  const reader = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (line.length < 2 || line.length > 8 * 1024 * 1024) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const record = asRecord(parsed);
        if (record) yield record;
      } catch {
        // A truncated or foreign line is skipped, never guessed at.
      }
    }
  } finally {
    reader.close();
  }
}

async function listFiles(root: string, accept: (name: string) => boolean, sinceMs: number | null, budget: { left: number }): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 6 || budget.left <= 0) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget.left <= 0) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile() && accept(entry.name)) {
        const info = await stat(path).catch(() => undefined);
        if (!info || info.size > MAX_BYTES_PER_FILE) continue;
        if (sinceMs !== null && info.mtimeMs < sinceMs) continue;
        budget.left -= 1;
        found.push(path);
      }
    }
  };
  await walk(root, 0);
  return found;
}

const inWindow = (timestamp: unknown, sinceMs: number | null): boolean => {
  if (sinceMs === null) return true;
  const ms = typeof timestamp === "number" ? timestamp : typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return !Number.isFinite(ms) || ms >= sinceMs;
};

// ---- Claude Code: <CLAUDE_CONFIG_DIR or ~/.claude>/projects/**/*.jsonl, assistant entries with message.usage.
async function scanClaude(location: string, sinceMs: number | null, totals: Totals): Promise<Pick<OtherAgentScanSource, "found" | "filesRead">> {
  const files = await listFiles(join(location, "projects"), (name) => name.endsWith(".jsonl"), sinceMs, { left: MAX_FILES_PER_AGENT });
  const seen = new Set<string>();
  for (const file of files) {
    for await (const entry of jsonLines(file)) {
      if (entry.type !== "assistant" || !inWindow(entry.timestamp, sinceMs)) continue;
      const message = asRecord(entry.message);
      const usage = asRecord(message?.usage);
      const modelId = text(message?.model);
      if (!usage || !modelId || modelId.startsWith("<")) continue;
      // The same streamed message can be logged on several lines; count it once.
      const id = text(message?.id);
      const requestId = text(entry.requestId);
      if (id) {
        const key = `${id}|${requestId ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const read = num(usage.cache_read_input_tokens);
      const write = num(usage.cache_creation_input_tokens);
      add(totals, {
        agent: "claude-code", modelId,
        inputTokens: num(usage.input_tokens) + read + write,
        outputTokens: num(usage.output_tokens), cacheReadTokens: read, cacheWriteTokens: write,
      });
    }
  }
  return { found: files.length > 0, filesRead: files.length };
}

// ---- Codex: <CODEX_HOME or ~/.codex>/sessions/**/rollout-*.jsonl; cumulative token_count events per session.
async function scanCodex(location: string, sinceMs: number | null, totals: Totals): Promise<Pick<OtherAgentScanSource, "found" | "filesRead">> {
  const files = await listFiles(join(location, "sessions"), (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), sinceMs, { left: MAX_FILES_PER_AGENT });
  for (const file of files) {
    let model = "unknown";
    let previous = { input: 0, cached: 0, write: 0, output: 0 };
    for await (const entry of jsonLines(file)) {
      const payload = asRecord(entry.payload);
      if (entry.type === "turn_context") {
        model = text(payload?.model) ?? model;
      } else if (entry.type === "event_msg" && payload?.type === "token_count") {
        const info = asRecord(payload.info);
        const total = asRecord(info?.total_token_usage);
        if (!total) continue;
        const current = { input: num(total.input_tokens), cached: num(total.cached_input_tokens), write: num(total.cache_write_input_tokens), output: num(total.output_tokens) };
        const delta = { input: Math.max(0, current.input - previous.input), cached: Math.max(0, current.cached - previous.cached), write: Math.max(0, current.write - previous.write), output: Math.max(0, current.output - previous.output) };
        previous = current;
        if (delta.input + delta.output === 0 || !inWindow(entry.timestamp, sinceMs)) continue;
        add(totals, { agent: "codex", modelId: model, inputTokens: delta.input, outputTokens: delta.output, cacheReadTokens: delta.cached, cacheWriteTokens: delta.write });
      }
    }
  }
  return { found: files.length > 0, filesRead: files.length };
}

// ---- Pi: <PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions/**/*.jsonl, message entries with usage and cost.
async function scanPi(location: string, sinceMs: number | null, totals: Totals): Promise<Pick<OtherAgentScanSource, "found" | "filesRead">> {
  const files = await listFiles(join(location, "sessions"), (name) => name.endsWith(".jsonl"), sinceMs, { left: MAX_FILES_PER_AGENT });
  for (const file of files) {
    for await (const entry of jsonLines(file)) {
      const message = asRecord(entry.message);
      const usage = asRecord(message?.usage);
      const modelId = text(message?.model);
      if (!usage || !modelId || !inWindow(entry.timestamp ?? message?.timestamp, sinceMs)) continue;
      const read = num(usage.cacheRead);
      const write = num(usage.cacheWrite);
      const cost = asRecord(usage.cost);
      const reported = typeof cost?.total === "number" && cost.total > 0 ? cost.total : undefined;
      add(totals, {
        agent: "pi", ...(text(message?.provider) ? { providerId: text(message?.provider) } : {}), modelId,
        inputTokens: num(usage.input) + read + write, outputTokens: num(usage.output), cacheReadTokens: read, cacheWriteTokens: write,
        ...(reported !== undefined ? { reportedCostUsd: reported } : {}),
      });
    }
  }
  return { found: files.length > 0, filesRead: files.length };
}

// ---- OpenCode: <XDG_DATA_HOME or ~/.local/share>/opencode/opencode.db, message.data JSON with tokens and cost.
async function scanOpenCode(location: string, sinceMs: number | null, totals: Totals): Promise<Pick<OtherAgentScanSource, "found" | "filesRead">> {
  // Loaded on demand through require: a bundler turns `import "node:sqlite"` into the npm package "sqlite",
  // which does not exist (same workaround as packages/services/src/session/tasksDatabase/startup.ts).
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const database = new DatabaseSync(join(location, "opencode.db"), { readOnly: true });
  try {
    const rows = database
      .prepare("select data, time_created as created from message where data like '%\"tokens\"%'")
      .all() as Array<{ data: string; created: number }>;
    let read = 0;
    for (const row of rows) {
      let data: Record<string, unknown> | undefined;
      try {
        data = asRecord(JSON.parse(row.data));
      } catch {
        continue;
      }
      const tokens = asRecord(data?.tokens);
      const modelId = text(data?.modelID);
      if (data?.role !== "assistant" || !tokens || !modelId || !inWindow(row.created, sinceMs)) continue;
      const cache = asRecord(tokens.cache);
      const cacheRead = num(cache?.read);
      const cacheWrite = num(cache?.write);
      const cost = typeof data.cost === "number" && data.cost > 0 ? data.cost : undefined;
      read += 1;
      add(totals, {
        agent: "opencode", ...(text(data.providerID) ? { providerId: text(data.providerID) } : {}), modelId,
        inputTokens: num(tokens.input) + cacheRead + cacheWrite, outputTokens: num(tokens.output) + num(tokens.reasoning), cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
        ...(cost !== undefined ? { reportedCostUsd: cost } : {}),
      });
    }
    return { found: true, filesRead: read };
  } finally {
    database.close();
  }
}

export function otherAgentLocations(env: NodeJS.ProcessEnv, home: string): Record<OtherAgentId, string> {
  const xdg = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  return {
    "claude-code": env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"),
    codex: env.CODEX_HOME?.trim() || join(home, ".codex"),
    opencode: join(xdg, "opencode"),
    pi: env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"),
  };
}

/** Scans every supported agent. An agent that is not installed or cannot be read is reported, not an error. */
export async function scanOtherAgentUsage(options: OtherAgentScanOptions = {}): Promise<OtherAgentScanResult> {
  const env = options.env ?? process.env;
  const locations = otherAgentLocations(env, options.home ?? homedir());
  const sinceMs = options.sinceMs ?? null;
  const totals: Totals = { usage: new Map() };
  const sources: OtherAgentScanSource[] = [];
  for (const agent of Object.keys(locations) as OtherAgentId[]) {
    const location = locations[agent];
    try {
      const present = await stat(location).then((info) => info.isDirectory(), () => false);
      if (!present) {
        sources.push({ agent, location, found: false, filesRead: 0 });
        continue;
      }
      const outcome =
        agent === "claude-code" ? await scanClaude(location, sinceMs, totals)
        : agent === "codex" ? await scanCodex(location, sinceMs, totals)
        : agent === "pi" ? await scanPi(location, sinceMs, totals)
        : (await stat(join(location, "opencode.db")).then(() => true, () => false)) ? await scanOpenCode(location, sinceMs, totals) : { found: false, filesRead: 0 };
      sources.push({ agent, location, ...outcome });
    } catch {
      sources.push({ agent, location, found: false, filesRead: 0, problem: "The history could not be read." });
    }
  }
  const usage = [...totals.usage.values()].sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
  return { scannedAt: (options.now ?? Date.now)(), sinceMs, sources, usage };
}
