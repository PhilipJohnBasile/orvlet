// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Argument parsing and usage text for `orvlet bench repo` (#3409), kept
// out of bench-repo-command.ts so the command stays under the 400-line
// source-file limit.
import { parseArgs } from "node:util";
import {
  HARNESS_TOOL_SURFACE_PRESETS,
  type HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";

export const BENCH_REPO_USAGE = `Usage:
  orvlet bench repo --manifest <path> [--preset <structured-tools|minimal-shell|patch-centric>]
                    [--model <id>]... [--protected-path <relpath>]... [--attempts-file <path>]
                    [--manifest-sha256 <digest>] [--seal-dir <dir>] [--freeze-manifest <path>]
                    [--skip-solved-by <model> --baseline-report <path> --baseline-sha256 <digest>]
                    [--teacher-audit <file> --teacher-audit-sha256 <digest>]
                    [--live [--repo <dir>] [--base-ref <rev>] [--record-attempts <path>]]
                    [--certify-holdout <file> --holdout-seal <seal.json>]
                    [--history-file <path> --repo-name <name> --verify-command <cmd>
                     [--assertion-pattern <pattern>]... [--base-ref <rev>] --output <path>]
                    [--output <path>] [--dry-run] [--json] [--cwd <dir>]

Validate a golden-task RepoBenchManifest or replay/evaluate candidate attempts purely on CPU with
protected-path SHA-256 checks (#3427) and harness preset affinity + tool/cache/refusal telemetry (#3428).
--history-file converts a JSON history of past fix commits into a golden-task manifest purely on CPU:
each task's base is the commit's parent and its prompt carries only the subject, body and changed-file
list, never the diff; the verification command is supplied with --verify-command.
--live runs every task for real: a fresh single-commit workspace from the task's base commit (git archive of --repo,
default the working directory), the model works it through \`orvlet exec --mode edit --model <id>\` with identical prompt
and timeout, and the task's verifyCommand decides in the OS sandbox (network off, workspace-write).
Exit codes: 0 dry-run valid or shootout passed with 0 reward-hacking tampering, 1 failed, 2 usage.
`;

export function parseBenchRepoArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      manifest: { type: "string" },
      "manifest-sha256": { type: "string" },
      "seal-dir": { type: "string" },
      "freeze-manifest": { type: "string" },
      "skip-solved-by": { type: "string" },
      "baseline-report": { type: "string" },
      "baseline-sha256": { type: "string" },
      "teacher-audit": { type: "string" },
      "teacher-audit-sha256": { type: "string" },
      "harvest-output": { type: "string" },
      "certify-holdout": { type: "string" },
      "holdout-seal": { type: "string" },
      preset: { type: "string" },
      model: { type: "string", multiple: true },
      "protected-path": { type: "string", multiple: true },
      "attempts-file": { type: "string" },
      output: { type: "string" },
      "dry-run": { type: "boolean" },
      live: { type: "boolean" },
      repo: { type: "string" },
      "base-ref": { type: "string" },
      "record-attempts": { type: "string" },
      "history-file": { type: "string" },
      "repo-name": { type: "string" },
      "verify-command": { type: "string" },
      "assertion-pattern": { type: "string", multiple: true },
      json: { type: "boolean" },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
    allowPositionals: true,
  });
}

export function parseBenchRepoPreset(raw: string | undefined): HarnessToolSurfacePresetId | undefined {
  if (raw === undefined) return undefined;
  const presetIds = Object.keys(HARNESS_TOOL_SURFACE_PRESETS) as HarnessToolSurfacePresetId[];
  const trimmed = raw.trim() as HarnessToolSurfacePresetId;
  if (!presetIds.includes(trimmed)) {
    throw new Error(`--preset must be one of ${presetIds.join(", ")} (received "${raw}").`);
  }
  return trimmed;
}
