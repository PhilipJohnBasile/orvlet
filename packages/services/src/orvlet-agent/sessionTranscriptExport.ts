// Redacted raw transcript of one session, written for "Copy as Markdown" (specs/conversation-export.md, row 2440).
// The Markdown names this file as its raw log; the file is the session's own protocol events with secrets removed.
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";

const SECRET_KEY = /^(?:api[-_]?key|authorization|auth|token|access[-_]?token|refresh[-_]?token|secret|client[-_]?secret|password|passwd|cookie|set-cookie|bearer)$/iu;
const MAX_DEPTH = 40;

/** Strings go through the shared secret redaction; values under secret-named keys are replaced outright. */
export function redactTranscriptValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactSecretText(value);
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => redactTranscriptValue(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) && typeof entry === "string" && entry ? "[REDACTED]" : redactTranscriptValue(entry, depth + 1);
  }
  return out;
}

export interface SessionTranscriptExport {
  /** Absolute path of the written file. */
  path: string;
  events: number;
}

/** Writes `<outDir>/session-<id>-<time>.json` (owner-only) and returns where; the file is replaced atomically. */
export async function writeRedactedTranscript(input: {
  outDir: string;
  sessionId: string;
  events: readonly unknown[];
  now: Date;
}): Promise<SessionTranscriptExport> {
  await mkdir(input.outDir, { recursive: true, mode: 0o700 });
  const safeId = input.sessionId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 80) || "session";
  const stamp = input.now.toISOString().replace(/[:.]/gu, "-");
  const path = join(input.outDir, `session-${safeId}-${stamp}.json`);
  const document = {
    kind: "orvlet-session-transcript",
    redacted: true,
    sessionId: input.sessionId,
    exportedAt: input.now.toISOString(),
    events: input.events.map((event) => redactTranscriptValue(event)),
  };
  const temp = `${path}.tmp`;
  await writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
  return { path, events: input.events.length };
}
