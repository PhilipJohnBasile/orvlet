/**
 * Per-turn routing log (row 2741): one rotating JSON line per assistant turn naming the path that answered
 * it. Ported from the owner's `routing_log.py` (earlier project, MIT, sole-authored). Local file only; never
 * breaks a reply: every failure is swallowed. The query is truncated, and no credential or full prompt is
 * stored.
 */
import { appendFile, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export type RoutingPath =
  | "deterministic"
  | "model"
  | "model-timeout"
  | "model-unavailable"
  | "tool-agent-loop"
  | "error";

export interface RoutingLogEntry {
  ts: number;
  path: RoutingPath;
  latencyMs: number;
  query: string;
  [extra: string]: unknown;
}

export interface RoutingLogOptions {
  file: string;
  /** Rotate when the file would grow past this many bytes. */
  maxBytes?: number;
  backups?: number;
  maxQueryChars?: number;
  now?: () => number;
}

export const ROUTING_LOG_DEFAULT_MAX_BYTES = 5_000_000;
export const ROUTING_LOG_DEFAULT_BACKUPS = 3;

export function createRoutingLog(options: RoutingLogOptions) {
  const maxBytes = options.maxBytes ?? ROUTING_LOG_DEFAULT_MAX_BYTES;
  const backups = options.backups ?? ROUTING_LOG_DEFAULT_BACKUPS;
  const maxQuery = options.maxQueryChars ?? 200;
  const now = options.now ?? Date.now;

  async function rotate(): Promise<void> {
    await rm(`${options.file}.${backups}`, { force: true });
    for (let index = backups - 1; index >= 1; index -= 1) {
      await rename(`${options.file}.${index}`, `${options.file}.${index + 1}`).catch(() => undefined);
    }
    await rename(options.file, `${options.file}.1`).catch(() => undefined);
  }

  return {
    /** Appends one line. Resolves true when written; never rejects. */
    async logTurn(path: RoutingPath, latencyMs: number, query: string, extra: Record<string, unknown> = {}): Promise<boolean> {
      try {
        const entry: RoutingLogEntry = {
          ...extra,
          ts: now(),
          path,
          latencyMs: Math.round(latencyMs * 10) / 10,
          query: String(query).slice(0, maxQuery),
        };
        const line = `${JSON.stringify(entry)}\n`;
        await mkdir(dirname(options.file), { recursive: true });
        const size = (await stat(options.file).catch(() => null))?.size ?? 0;
        if (size > 0 && size + Buffer.byteLength(line) > maxBytes) await rotate();
        await appendFile(options.file, line, { mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    },
    /** The newest entries (newest last) across the current file and its backups, for a local viewer. */
    async readRecent(limit = 100): Promise<RoutingLogEntry[]> {
      const entries: RoutingLogEntry[] = [];
      for (let index = backups; index >= 0; index -= 1) {
        const text = await readFile(index === 0 ? options.file : `${options.file}.${index}`, "utf8").catch(() => "");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            entries.push(JSON.parse(line) as RoutingLogEntry);
          } catch {
            // A damaged line is skipped, never fatal.
          }
        }
      }
      return entries.slice(-limit);
    },
  };
}

export function defaultRoutingLogFile(dataDir: string): string {
  return join(dataDir, "logs", "routing-log.jsonl");
}
