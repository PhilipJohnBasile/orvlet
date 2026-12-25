import { Worker } from "node:worker_threads";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  convertCursorConversation,
  type CursorComposerSummary,
} from "@orvlet/shared/task-bundle-cursor";
import type { TaskImportFileResult } from "@orvlet/shared/task-bundle-converters";

const CURSOR_DATABASE_WORKER = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { existsSync } = require("node:fs");
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

function text(value) {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return "";
}

function finish(result) {
  parentPort.postMessage(result);
}

if (!existsSync(workerData.databasePath)) {
  finish({ status: "missing" });
} else {
  let database;
  try {
    database = new DatabaseSync(workerData.databasePath, { readOnly: true });
    database.exec("PRAGMA query_only = ON");
    const table = database.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get("cursorDiskKV");
    if (!table) {
      finish({ status: "unsupported" });
    } else {
      const columns = database.prepare("PRAGMA table_info(cursorDiskKV)").all();
      const names = new Set(columns.map((column) => column.name));
      if (!names.has("key") || !names.has("value")) {
        finish({ status: "unsupported" });
      } else if (workerData.action === "list") {
        const rows = database.prepare("SELECT key, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.composerId') END AS composerId, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.name') END AS name, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.createdAt') END AS createdAt, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.lastUpdatedAt') END AS lastUpdatedAt, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_array_length(CAST(value AS TEXT), '$.conversation') END AS inlineCount, CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_array_length(CAST(value AS TEXT), '$.fullConversationHeadersOnly') END AS headerCount FROM cursorDiskKV WHERE key GLOB 'composerData:*' AND length(value) <= 20971520 ORDER BY CASE WHEN json_valid(CAST(value AS TEXT)) THEN COALESCE(CAST(json_extract(CAST(value AS TEXT), '$.lastUpdatedAt') AS REAL), CAST(json_extract(CAST(value AS TEXT), '$.createdAt') AS REAL), 0) ELSE 0 END DESC, rowid DESC LIMIT 100")
          .all()
          .map((row) => ({
            key: String(row.key ?? ""),
            composerId: row.composerId,
            name: row.name,
            createdAt: row.createdAt,
            updatedAt: row.lastUpdatedAt,
            messageCount: Number(row.inlineCount) > 0 ? row.inlineCount : row.headerCount,
          }));
        finish({ status: "ok", rows });
      } else {
        const composerId = workerData.composerId;
        const composerRow = database.prepare("SELECT CASE WHEN length(value) <= ? THEN value ELSE NULL END AS value, length(value) > ? AS tooLarge FROM cursorDiskKV WHERE key = ?").get(MAX_IMPORT_BYTES, MAX_IMPORT_BYTES, "composerData:" + composerId);
        if (!composerRow) {
          finish({ status: "not-found" });
        } else if (composerRow.tooLarge) {
          finish({ status: "too-large" });
        } else {
          const composerText = text(composerRow.value);
          let totalBytes = Buffer.byteLength(composerText, "utf8");
          if (totalBytes > MAX_IMPORT_BYTES) {
            finish({ status: "too-large" });
          } else {
          let headers = [];
          try {
            const composer = JSON.parse(composerText);
            if ((!Array.isArray(composer?.conversation) || composer.conversation.length === 0) && Array.isArray(composer?.fullConversationHeadersOnly)) {
              headers = composer.fullConversationHeadersOnly
                .map((header) => typeof header?.bubbleId === "string" ? header.bubbleId : "")
                .filter((id) => /^[A-Za-z0-9_-]{1,128}$/u.test(id))
                .slice(0, 5000);
            }
          } catch {
            // The pure converter returns the user-facing malformed-record error.
          }
          const selectBubble = database.prepare("SELECT CASE WHEN length(value) <= ? THEN value ELSE NULL END AS value, length(value) > ? AS tooLarge FROM cursorDiskKV WHERE key = ?");
          const bubbles = [];
          for (const bubbleId of headers) {
            const row = selectBubble.get(MAX_IMPORT_BYTES, MAX_IMPORT_BYTES, "bubbleId:" + composerId + ":" + bubbleId);
            if (row?.tooLarge) {
              totalBytes = MAX_IMPORT_BYTES + 1;
              break;
            }
            const value = row ? text(row.value) : "";
            totalBytes += Buffer.byteLength(value, "utf8");
            bubbles.push({ bubbleId, value });
            if (totalBytes > MAX_IMPORT_BYTES) break;
          }
          finish(totalBytes > MAX_IMPORT_BYTES ? { status: "too-large" } : { status: "ok", composer: composerText, bubbles });
          }
        }
      }
    }
  } catch (error) {
    finish({ status: "error", code: typeof error?.code === "string" ? error.code : undefined });
  } finally {
    database?.close();
  }
}
`;

const WORKER_TIMEOUT_MS = 15_000;
const CURSOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

type CursorWorkerResponse =
  | { status: "missing" | "unsupported" | "not-found" | "too-large" }
  | { status: "error"; code?: string }
  | { status: "ok"; rows: Array<{ key: string; composerId?: unknown; name?: unknown; createdAt?: unknown; updatedAt?: unknown; messageCount?: unknown }> }
  | { status: "ok"; composer: string; bubbles: Array<{ bubbleId: string; value: string }> };

export function resolveCursorChatDatabasePath(
  homeDirectory = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === "darwin") {
    return join(homeDirectory, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (platform === "linux") {
    return join(homeDirectory, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
  }
  return undefined;
}

async function readCursorDatabase(input: {
  databasePath: string;
  action: "list" | "read";
  composerId?: string;
}): Promise<CursorWorkerResponse> {
  const worker = new Worker(CURSOR_DATABASE_WORKER, {
    eval: true,
    workerData: input,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
  });
  return await new Promise<CursorWorkerResponse>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(new Error("Reading Cursor chat history timed out."));
    }, WORKER_TIMEOUT_MS);
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    worker.once("message", (value: unknown) => {
      if (!value || typeof value !== "object" || !("status" in value)) {
        settle(() => reject(new Error("The Cursor history reader returned an invalid response.")));
        return;
      }
      settle(() => resolve(value as CursorWorkerResponse));
    });
    worker.once("error", () => {
      settle(() => reject(new Error("Could not read Cursor chat history.")));
    });
    worker.once("exit", (code) => {
      if (!settled && code !== 0) {
        settle(() => reject(new Error("Could not read Cursor chat history.")));
      }
    });
  });
}

function parseComposerSummary(row: {
  key: string;
  composerId?: unknown;
  name?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  messageCount?: unknown;
}): CursorComposerSummary | undefined {
  if (!row.key.startsWith("composerData:")) return undefined;
  const composerId = row.key.slice("composerData:".length);
  if (typeof row.composerId !== "string" || row.composerId !== composerId) return undefined;
  const createdAt = typeof row.createdAt === "number" && Number.isFinite(row.createdAt) ? row.createdAt : undefined;
  const updatedAt = typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt;
  const messageCount = typeof row.messageCount === "number" && Number.isFinite(row.messageCount) ? Math.max(0, Math.floor(row.messageCount)) : 0;
  return {
    composerId,
    title: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Cursor conversation",
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    messageCount,
  };
}

export async function listCursorConversations(options: {
  homeDirectory?: string;
  platform?: NodeJS.Platform;
} = {}): Promise<{ found: boolean; dbPath: string; items: CursorComposerSummary[] }> {
  const dbPath = resolveCursorChatDatabasePath(options.homeDirectory, options.platform);
  if (!dbPath) {
    throw new Error("Cursor chat history is available on macOS and Linux only.");
  }
  const response = await readCursorDatabase({ databasePath: dbPath, action: "list" });
  if (response.status === "missing") return { found: false, dbPath, items: [] };
  if (response.status === "error") {
    throw new Error(`Could not read Cursor chat history${response.code ? ` (${response.code})` : ""}.`);
  }
  if (response.status === "too-large") throw new Error("A Cursor conversation record exceeds the supported import size.");
  if (response.status === "unsupported") {
    throw new Error("This Cursor database does not contain the supported chat-history table.");
  }
  if (response.status !== "ok" || !("rows" in response)) {
    throw new Error("The Cursor history reader returned an invalid list response.");
  }
  const items = response.rows
    .map(parseComposerSummary)
    .filter((item): item is CursorComposerSummary => item !== undefined)
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.composerId.localeCompare(right.composerId))
    .slice(0, 100);
  return { found: true, dbPath, items };
}

export async function readCursorConversation(
  composerId: string,
  options: { homeDirectory?: string; platform?: NodeJS.Platform } = {},
): Promise<TaskImportFileResult> {
  if (!CURSOR_ID_PATTERN.test(composerId)) {
    return { ok: false, error: "Enter a valid Cursor conversation id." };
  }
  const dbPath = resolveCursorChatDatabasePath(options.homeDirectory, options.platform);
  if (!dbPath) return { ok: false, error: "Cursor chat history is available on macOS and Linux only." };
  const response = await readCursorDatabase({ databasePath: dbPath, action: "read", composerId });
  if (response.status === "missing" || response.status === "not-found") {
    return { ok: false, error: "No Cursor conversation was found with that id." };
  }
  if (response.status === "error") {
    throw new Error(`Could not read Cursor chat history${response.code ? ` (${response.code})` : ""}.`);
  }
  if (response.status === "too-large") return { ok: false, error: "This Cursor conversation is larger than 20 MiB." };
  if (response.status === "unsupported") {
    throw new Error("This Cursor database does not contain the supported chat-history table.");
  }
  if (response.status !== "ok" || !("composer" in response)) {
    throw new Error("The Cursor history reader returned an invalid conversation response.");
  }
  let composer: unknown;
  try {
    composer = JSON.parse(response.composer) as unknown;
  } catch {
    return { ok: false, error: "This Cursor conversation is not valid JSON." };
  }
  const bubbleRows = new Map<string, unknown>();
  for (const row of response.bubbles) {
    if (!row.value) continue;
    try {
      bubbleRows.set(row.bubbleId, JSON.parse(row.value) as unknown);
    } catch {
      // Keep the bubble absent so the pure converter counts it as a skipped record.
    }
  }
  return convertCursorConversation({ composer, bubbleRows });
}
