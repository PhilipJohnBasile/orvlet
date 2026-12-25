import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sanitizeModelIODebugRecord } from "./runner-debug-redaction.js";
import { stringMetadata } from "./runner-record.js";
import { buildModelIOCompactionState, compactModelIORecord, prepareModelIORecordForWrite, type ModelIOCompactionState } from "./runner-debug-compaction.js";

// In the production environment, at most a limited number of model-io session files are retained; when exceeded, the oldest are removed.
const MAX_ROLLOUT_FILES = 3;
// Individual production-environment session model-io diagnostic logs must not grow without bound and affect the main agent process.
const MAX_ROLLOUT_SESSION_BYTES = 64 * 1024 * 1024;
// Development mode keeps more of them, but still prevents any individual debug file from growing without bound.
const MAX_DEBUG_SESSION_BYTES = 256 * 1024 * 1024;
// After a cache miss or file overrun, write a baseline while keeping only the most recent context, avoiding a huge record being written again when a long session restarts.
const MAX_ROLLOUT_BASELINE_MESSAGES = 64;
const MAX_DEBUG_BASELINE_MESSAGES = 256;
const modelIOCompactionStates = new Map<string, ModelIOCompactionState>();

export function writeModelIODebugRecord(
  record: Record<string, unknown>,
  debugDir?: string,
  isDev?: boolean,
  modelIoFullRetentionEnabled = false,
  redactCredentials?: (value: string) => string,
): void {
  try {
    // model-I/O Diagnosis is permanent AI SDK of request/response headers,
    // The time Provider of JWT, Coding Plan Key and ticket It will be written by session The name of the document.
    // Remote detection of the network on the unified sliding border, guaranteed generate/stream The subsequent calls will not be missed.
    const sanitizedRecord = sanitizeModelIODebugRecord(record, redactCredentials);
    const development = isDev ?? false;
    const dir = debugDir ?? getModelIOBaseDir(isDev ?? false);
    mkdirSync(dir, { recursive: true });
    const sessionSegment =
      sanitizeFileSegment(stringMetadata(sanitizedRecord.sessionId)) || "no-session";
    const fileName = `model-io-${sessionSegment}.jsonl`;
    const filePath = join(dir, fileName);
    const fileExists = existsSync(filePath);
    if (modelIoFullRetentionEnabled) {
      // The total retention remains over the unified de-allergic boundary, but over the turnover, limit re-set, production cutting and up-to-down compression.
      // This is the user’s clearly selected diagnosis pattern; update compaction state After closing the next time bounded Writing a smooth continuation.
      appendFileSync(filePath, `${stringifyDebugRecord(sanitizedRecord)}\n`, "utf8");
      modelIOCompactionStates.set(filePath, buildModelIOCompactionState(sanitizedRecord));
      return;
    }
    // The production(rollout)The maximum capacity,Avoid long-lasting running the disc explosion;developmental(debug)It also retains a higher single document limit.
    // the same session For each model request, a full up-to-down file will be created, forming a triangular repetition;
    // Now change to one session a JSONL New documents, new requests append With the same document, only new session Participate in elimination.
    if (!development && !fileExists) {
      rotateModelIOFiles(dir, MAX_ROLLOUT_FILES - 1);
    }
    const existingBytes = fileExists ? readFileSize(filePath) : 0;
    const maxSessionBytes = development ? MAX_DEBUG_SESSION_BYTES : MAX_ROLLOUT_SESSION_BYTES;
    const resetForSizeLimit = existingBytes >= maxSessionBytes;
    const preparedRecord = prepareModelIORecordForWrite(sanitizedRecord, development);
    const previousState =
      fileExists && !resetForSizeLimit ? modelIOCompactionStates.get(filePath) : undefined;
    const compacted = compactModelIORecord(preparedRecord, previousState, {
      maxBaselineMessages: development
        ? MAX_DEBUG_BASELINE_MESSAGES
        : MAX_ROLLOUT_BASELINE_MESSAGES,
      preserveFullBodyMessages: Boolean(preparedRecord.error),
    });
    const recordToWrite = resetForSizeLimit
      ? {
          ...compacted,
          modelIOReset: {
            maxFileBytes: maxSessionBytes,
            previousFileBytes: existingBytes,
            reason: "session_file_size_limit",
          },
        }
      : compacted;
    const line = `${stringifyDebugRecord(recordToWrite)}\n`;
    if (resetForSizeLimit) {
      // Every time append Previous Sync Reading and expand The whole history JSONL So long session of rollout
      // The document reached GB The class will be UTF-8 Conversion/V8 The distribution phase native crash. Replacement of the excess time
      // current bounded baseline, Diagnostic logs are not threatened agent The main process.
      writeFileSync(filePath, line, "utf8");
    } else {
      appendFileSync(filePath, line, "utf8");
    }
    modelIOCompactionStates.set(filePath, buildModelIOCompactionState(preparedRecord));
  } catch {
    // Model I/O debug logging must never affect the model request path.
  }
}

// Guaranteed under the catalogue model-io-*.jsonl The number of documents does not exceed maxFiles(for this new session The document remains maxFiles-1).
function rotateModelIOFiles(dir: string, maxFiles: number): void {
  let files: string[];
  try {
    files = readdirSync(dir).filter(
      (name) => name.startsWith("model-io-") && name.endsWith(".jsonl"),
    );
  } catch {
    return; // The directory is just created/Read about failure,No need to eliminate
  }

  let removeCount = files.length - maxFiles;
  if (removeCount <= 0) {
    return;
  }

  const oldestFirst = files
    .map((name) => {
      try {
        return { name, mtimeMs: statSync(join(dir, name)).mtimeMs };
      } catch {
        return { name, mtimeMs: 0 };
      }
    })
    .sort((left, right) => left.mtimeMs - right.mtimeMs)
    .map((entry) => entry.name);
  for (const name of oldestFirst) {
    if (removeCount <= 0) break;
    const filePath = join(dir, name);
    try {
      rmSync(filePath, { force: true });
      modelIOCompactionStates.delete(filePath);
      removeCount -= 1;
    } catch {
      // Unilaterally deleted failure does not prevent writing
    }
  }
}

// Only keep the file name security characters,The rest is covered -,Long time to avoid touching Windows The length limit of the route.
function sanitizeFileSegment(value?: string): string {
  if (!value) {
    return "";
  }
  return value
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

// storage profile Rollback deleted custom CLI Root modules, remains import will give adapters cannot be built.
// Keep history here: development style writing ~/.orvlet/cli/debug, Production Writing ~/.orvlet/cli/rollout.
function getModelIOBaseDir(isDev: boolean): string {
  return join(homedir(), ".orvlet", "cli", isDev ? "debug" : "rollout");
}

function stringifyDebugRecord(record: Record<string, unknown>): string {
  return JSON.stringify(record);
}

function readFileSize(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}
