// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// History-to-task conversion for `orvlet bench repo` (#3409,
// specs/council-r2-wave-b1-cli-wiring.md): a past fix commit becomes a
// golden task whose base is the commit's parent, so a candidate model is
// scored on reproducing the fix from the pre-fix state. Only the commit's
// subject, body and changed-file list enter the prompt — never the diff —
// so the task cannot leak its own solution. The verification command is
// always supplied by the caller; history alone never invents one.
import { z } from "zod";
import {
  repoBenchTaskSchema,
  validateRepoBenchManifest,
  type RepoBenchManifest,
  type RepoBenchTask,
} from "./repo-bench-harness.js";

export const HISTORY_TASK_ID_SHA_PREFIX_LENGTH = 8;
export const HISTORY_TASK_DEFAULT_TIMEOUT_MS = 120_000;
export const HISTORY_TASK_DEFAULT_WEIGHT = 1;
export const HISTORY_MAX_COMMITS = 100;
export const HISTORY_MAX_CHANGED_FILES = 200;
export const HISTORY_MAX_BODY_LENGTH = 4_096;

const hexSha = z.string().trim().regex(/^[a-f0-9]{4,64}$/u);

export const repoBenchHistoryCommitSchema = z
  .object({
    sha: hexSha,
    parentSha: hexSha,
    subject: z.string().trim().min(1).max(240),
    body: z.string().max(HISTORY_MAX_BODY_LENGTH).optional(),
    changedFiles: z.array(z.string().trim().min(1).max(512)).max(HISTORY_MAX_CHANGED_FILES).default([]),
    authorDate: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export type RepoBenchHistoryCommit = z.infer<typeof repoBenchHistoryCommitSchema>;

export function parseRepoBenchHistory(raw: unknown): RepoBenchHistoryCommit[] {
  const commits = z.array(repoBenchHistoryCommitSchema).min(1).max(HISTORY_MAX_COMMITS).parse(raw);
  const seen = new Set<string>();
  for (const commit of commits) {
    if (seen.has(commit.sha)) throw new Error(`Duplicate commit '${commit.sha}' in history input.`);
    seen.add(commit.sha);
  }
  return commits;
}

export interface RepoBenchHistoryTaskOptions {
  readonly verifyCommand: string;
  readonly assertionPatterns?: readonly string[];
  readonly timeoutMs?: number;
  readonly weight?: number;
  readonly id?: string;
  readonly prompt?: string;
}

function defaultHistoryPrompt(commit: RepoBenchHistoryCommit): string {
  const sections = [commit.subject];
  if (commit.body?.trim()) sections.push(commit.body.trim());
  if (commit.changedFiles.length > 0) {
    sections.push(`Changed files:\n${commit.changedFiles.map((file) => `- ${file}`).join("\n")}`);
  }
  return sections.join("\n\n");
}

export function buildRepoBenchTaskFromCommit(rawCommit: unknown, options: RepoBenchHistoryTaskOptions): RepoBenchTask {
  const commit = repoBenchHistoryCommitSchema.parse(rawCommit);
  if (commit.parentSha === commit.sha) {
    throw new Error(`Commit '${commit.sha}' has no distinct parent to use as its task base.`);
  }
  const prompt = options.prompt?.trim() || defaultHistoryPrompt(commit);
  return repoBenchTaskSchema.parse({
    id: options.id?.trim() || `history-${commit.sha.slice(0, HISTORY_TASK_ID_SHA_PREFIX_LENGTH)}`,
    title: commit.subject,
    baseCommit: commit.parentSha,
    prompt,
    verifyCommand: options.verifyCommand,
    assertionPatterns: options.assertionPatterns ?? [],
    timeoutMs: options.timeoutMs ?? HISTORY_TASK_DEFAULT_TIMEOUT_MS,
    weight: options.weight ?? HISTORY_TASK_DEFAULT_WEIGHT,
  });
}

export interface RepoBenchHistoryManifestOptions extends RepoBenchHistoryTaskOptions {
  readonly repoName: string;
  readonly baseRef?: string;
}

export function buildRepoBenchManifestFromHistory(
  rawCommits: unknown,
  options: RepoBenchHistoryManifestOptions,
): RepoBenchManifest {
  const commits = parseRepoBenchHistory(rawCommits);
  const tasks = commits.map((commit) => buildRepoBenchTaskFromCommit(commit, options));
  return validateRepoBenchManifest({
    version: 1,
    repoName: options.repoName,
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
    tasks,
  });
}
