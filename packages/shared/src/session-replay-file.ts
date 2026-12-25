// Replay files (specs/session-replay.md): validation of a file before it is shown, and the string
// mapping Export replay uses for redaction. Pure.
import { z } from "zod";
import {
  isRecord,
  SESSION_REPLAY_FORMAT,
  SESSION_REPLAY_LIMITS,
  SESSION_REPLAY_VERSION,
  type SessionReplay,
  type SessionReplayStep,
} from "./session-replay-model.js";

const stepBase = {
  index: z.number().int().nonnegative(),
  timestamp: z.number().finite(),
  depth: z.union([z.literal(0), z.literal(1)]),
};
const count = z.number().int().nonnegative().optional();
const diffFileSchema = z.object({
  path: z.string().max(4_096),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  lines: z.array(z.string()).max(SESSION_REPLAY_LIMITS.diffLinesPerFile),
  omittedLines: count,
});
const subagentStatusSchema = z.enum(["success", "failed", "cancelled", "lost", "running"]);

export const sessionReplayStepSchema = z.discriminatedUnion("kind", [
  z.object({ ...stepBase, kind: z.literal("user"), text: z.string(), attachments: z.array(z.string()).max(100).optional() }),
  z.object({ ...stepBase, kind: z.literal("assistant"), text: z.string(), textOmittedChars: count }),
  z.object({
    ...stepBase,
    kind: z.literal("tool"),
    toolName: z.string().max(256),
    subject: z.string().max(1_000).optional(),
    status: z.enum(["completed", "failed", "denied", "stopped", "running"]),
    input: z.string(),
    inputOmittedChars: count,
    output: z.string(),
    outputOmittedChars: count,
    outputShortenedByHost: z.literal(true).optional(),
    error: z.string().optional(),
  }),
  z.object({
    ...stepBase,
    kind: z.literal("diff"),
    toolName: z.string().max(256),
    files: z.array(diffFileSchema).max(SESSION_REPLAY_LIMITS.diffFiles),
    omittedFiles: count,
  }),
  z.object({
    ...stepBase,
    kind: z.literal("subagent-start"),
    subagentId: z.string().max(512),
    agentType: z.string().max(256),
    title: z.string().max(2_000),
  }),
  z.object({
    ...stepBase,
    kind: z.literal("subagent-end"),
    subagentId: z.string().max(512),
    agentType: z.string().max(256),
    title: z.string().max(2_000),
    status: subagentStatusSchema,
    summary: z.string().optional(),
    unreadable: z.literal(true).optional(),
  }),
]);

export const sessionReplayFileSchema = z.object({
  format: z.literal(SESSION_REPLAY_FORMAT),
  version: z.literal(SESSION_REPLAY_VERSION),
  title: z.string().max(2_000),
  taskId: z.string().max(512),
  recordedAt: z.number().finite(),
  generatedAt: z.number().finite(),
  redacted: z.boolean().optional(),
  omitted: z.object({ steps: count, subagents: count, subagentSteps: count }).optional(),
  steps: z.array(sessionReplayStepSchema).max(SESSION_REPLAY_LIMITS.steps),
});

export type SessionReplayParseResult = { ok: true; replay: SessionReplay } | { ok: false; error: string };

/** Validates the text of a replay file; errors are plain English sentences. */
export function parseSessionReplayFile(text: string): SessionReplayParseResult {
  if (text.length > SESSION_REPLAY_LIMITS.fileBytes) {
    return { ok: false, error: "This replay file is too large (over 20 MB)." };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "This file is not a replay: it is not valid JSON." };
  }
  if (!isRecord(raw) || raw.format !== SESSION_REPLAY_FORMAT) {
    return { ok: false, error: "This file is not an Orvlet replay." };
  }
  if (raw.version !== SESSION_REPLAY_VERSION) {
    return { ok: false, error: "This replay was saved by a newer version of Orvlet and cannot be opened." };
  }
  const parsed = sessionReplayFileSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "This replay file is damaged and cannot be opened." };
  // Step positions are the player's; renumber so a hand-edited file cannot confuse it.
  const steps = parsed.data.steps.map((step, index) => ({ ...step, index })) as SessionReplayStep[];
  return { ok: true, replay: { ...(parsed.data as SessionReplay), steps } };
}

/** Applies `redact` to every string a replay carries (titles, text, inputs, outputs, paths, diffs). */
export function mapSessionReplayStrings(replay: SessionReplay, redact: (text: string) => string): SessionReplay {
  const deep = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(deep);
    if (isRecord(value)) {
      const next: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        next[key] = key === "format" || key === "kind" || key === "status" ? entry : deep(entry);
      }
      return next;
    }
    return value;
  };
  return deep(replay) as SessionReplay;
}
