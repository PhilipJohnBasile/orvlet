// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `--history-file` mode for `orvlet bench repo` (#3409): converts a JSON
// history of past fix commits into a golden-task RepoBenchManifest. The
// history file crosses a process boundary, so it is runtime-validated by
// the shared converter before anything is written; the manifest is
// written exclusively so an existing file is never overwritten.
import { resolve } from "node:path";
import { buildRepoBenchManifestFromHistory } from "@orvlet/shared/cli-and-ops/repo-bench-history";
import { readBenchFile, writeExclusiveBenchFile } from "./bench-repo-replay-input.js";

export interface BenchRepoHistoryOptions {
  readonly historyFile: string;
  readonly output: string;
  readonly repoName: string;
  readonly verifyCommand: string;
  readonly baseRef?: string;
  readonly assertionPatterns?: readonly string[];
  readonly timeoutMs?: number;
  readonly weight?: number;
}

export type BenchRepoHistoryModeResult =
  | { readonly status: "converted"; readonly taskCount: number }
  | { readonly status: "usage" }
  | { readonly status: "failed"; readonly error: unknown };

export interface BenchRepoHistoryModeArgs {
  readonly historyFile?: string;
  readonly repoName?: string;
  readonly verifyCommand?: string;
  readonly output?: string;
  readonly baseRef?: string;
  readonly assertionPatterns?: readonly string[];
  readonly manifest?: string;
  readonly live?: boolean;
  readonly attemptsFile?: string;
  readonly dryRun?: boolean;
  readonly positionals: readonly string[];
}

/** Validates the `--history-file` flag combination and converts, without touching stdout/stderr. */
export async function runBenchRepoHistoryMode(baseDir: string, args: BenchRepoHistoryModeArgs): Promise<BenchRepoHistoryModeResult> {
  if (args.positionals.length > 0 || !args.historyFile?.trim() || !args.repoName?.trim() ||
      !args.verifyCommand?.trim() || !args.output?.trim() ||
      args.manifest !== undefined || args.live || args.attemptsFile !== undefined || args.dryRun) {
    return { status: "usage" };
  }
  try {
    const taskCount = await writeHistoryManifest(baseDir, {
      historyFile: args.historyFile.trim(),
      output: args.output.trim(),
      repoName: args.repoName.trim(),
      verifyCommand: args.verifyCommand.trim(),
      ...(args.baseRef?.trim() ? { baseRef: args.baseRef.trim() } : {}),
      ...(args.assertionPatterns?.length ? { assertionPatterns: args.assertionPatterns } : {}),
    });
    return { status: "converted", taskCount };
  } catch (error) {
    return { status: "failed", error };
  }
}

export async function writeHistoryManifest(baseDir: string, options: BenchRepoHistoryOptions): Promise<number> {
  const bytes = await readBenchFile(resolve(baseDir, options.historyFile), "History file");
  const manifest = buildRepoBenchManifestFromHistory(JSON.parse(bytes.toString("utf8")), {
    repoName: options.repoName,
    verifyCommand: options.verifyCommand,
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
    ...(options.assertionPatterns ? { assertionPatterns: options.assertionPatterns } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.weight !== undefined ? { weight: options.weight } : {}),
  });
  await writeExclusiveBenchFile(resolve(baseDir, options.output), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.tasks.length;
}
