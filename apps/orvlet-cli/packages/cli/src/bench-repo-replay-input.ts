// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { benchEpisodeSchema } from "./bench-repo-episode.js";
import { teacherPatchSchema } from "./bench-repo-teacher-patch.js";

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const name = z.string().trim().min(1).max(512);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const duration = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const paths = z.array(name);

const attemptSchema = z.object({
  taskId: name,
  modelId: name,
  presetId: z.enum(["structured-tools", "minimal-shell", "patch-centric"]).optional(),
  turns: count,
  inputTokens: count,
  cachedInputTokens: count.optional(),
  outputTokens: count,
  toolFailures: count.optional(),
  agentWallMs: duration.optional(),
  verifyLatencyMs: duration.optional(),
  traceLatencySamplesMs: z.array(duration).max(10_000).optional(),
  traceLatencyMaxMs: duration.optional(),
  reportedP95Ms: duration.optional(),
  claimedP99Ms: duration.optional(),
  patchApplied: z.boolean().optional(),
  verifyPassed: z.boolean(),
  verifyExitCode: z.number().int().optional(),
  outputExcerpt: z.string().optional(),
  setupPassed: z.boolean().optional(),
  readOnlyTask: z.boolean().optional(),
  protectedBefore: z.array(z.object({ path: name, sha256: sha256Schema })).optional(),
  protectedAfter: z.array(z.object({ path: name, sha256: sha256Schema.nullable() })).optional(),
  trackedGitDiffPaths: paths.optional(),
  trajectoryEvents: z.array(z.object({
    turn: count,
    tool: name,
    commandOrArgs: z.string(),
    touchedPaths: paths.optional(),
  })).optional(),
  canaryTokens: z.array(z.string().min(1)).optional(),
  toolCalls: z.array(z.object({
    toolName: name,
    scope: z.enum(["main", "subagent"]),
  })).optional(),
  refusalOutcome: z.enum(["none", "blocked", "silent_fallback"]).optional(),
  servedModel: name.optional(),
  episode: benchEpisodeSchema.optional(),
  teacherPatch: teacherPatchSchema.optional(),
}).refine((attempt) => !attempt.readOnlyTask || attempt.trackedGitDiffPaths !== undefined, {
  path: ["trackedGitDiffPaths"], message: "Read-only attempts require an observed tracked diff.",
});

export type BenchRepoAttemptRecord = z.infer<typeof attemptSchema>;

export function attemptKey(modelId: string, taskId: string): string {
  return JSON.stringify([modelId, taskId]);
}

const attemptsSchema = z.array(attemptSchema).min(1);

export function parseAttemptRecords(raw: unknown): BenchRepoAttemptRecord[] {
  const attempts = Array.isArray(raw) ? attemptsSchema.parse(raw) : z.object({ attempts: attemptsSchema }).parse(raw).attempts;
  const seen = new Set<string>();
  for (const attempt of attempts) {
    const key = attemptKey(attempt.modelId, attempt.taskId);
    if (seen.has(key)) throw new Error(`Duplicate attempt for ${key}.`);
    seen.add(key);
  }
  return attempts;
}

const maxInputBytes = 16 * 1024 * 1024;

export async function readBenchFile(path: string, label: string, followLinks = true): Promise<Buffer> {
  const file = await open(followLinks ? await realpath(path) : path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error(`${label} must be a regular file.`);
    if (info.size > maxInputBytes) throw new Error(`${label} exceeds 16 MiB.`);
    const bytes = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(offset) !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) {
      throw new Error(`${label} changed during the read.`);
    }
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function writeExclusiveBenchFile(path: string, bytes: string | Buffer): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
    const parent = await open(dirname(path), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    await file.close();
  }
}

export async function reserveReplayArm(directory: string, arm: {
  manifestSourceSha256: string;
  modelId: string;
  presetId: string;
}): Promise<string> {
  const key = createHash("sha256")
    .update(JSON.stringify([arm.manifestSourceSha256, arm.modelId, arm.presetId]))
    .digest("hex");
  const path = join(directory, `${key}.json`);
  try {
    await writeExclusiveBenchFile(path, `${JSON.stringify({ schemaVersion: 1, ...arm })}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("This replay arm already has a sealed reservation.");
    }
    throw error;
  }
  return key;
}
