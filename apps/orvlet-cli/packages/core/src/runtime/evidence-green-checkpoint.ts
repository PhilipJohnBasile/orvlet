// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Termination-Lag Auto-Checkpoint helpers (specs/evidence-conditioned-execution.md, arXiv:2611.14960).
// Captures bounded in-memory git diffs through the repository's hardened read-only Git entry point
// without writing to git refs, index, or working tree.
import { createHash } from "node:crypto";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";

export const GREEN_PATCH_CHECKPOINT_MAX_BYTES = 2 * 1024 * 1024;
const GIT_DIFF_TIMEOUT_MS = 10_000;

export interface CapturedWorkspaceDiff {
  diff: string;
  byteLength: number;
  truncated: boolean;
  isGitRepo: boolean;
}

export interface GreenPatchCheckpoint {
  step: number;
  command: string;
  timestamp: number;
  hash: string;
  diff: string;
  byteLength: number;
  truncated: boolean;
  isGitRepo: boolean;
  mutatedFiles: string[];
}

export interface TerminationLagWarning {
  code: "ECLOOP_TERMINATION_LAG_REGRESSION" | "ECLOOP_TERMINATION_LAG_BUDGET";
  checkpointStep: number;
  checkpointHash: string;
  checkpointCommand: string;
  trigger: "test_regression" | "turn_budget";
  failingCommand?: string;
  failingExitCode?: number;
  message: string;
}

export type WorkspaceDiffCapturer = (
  workspaceRoot: string,
  maxBytes: number,
) => Promise<CapturedWorkspaceDiff>;

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Truncates UTF-8 text cleanly without splitting multibyte characters. */
export function boundUtf8Text(text: string, maxBytes: number): {
  text: string;
  byteLength: number;
  truncated: boolean;
} {
  const cap = Math.max(0, Math.floor(maxBytes));
  const encoded = Buffer.from(text, "utf8");
  if (encoded.byteLength <= cap) {
    return { text, byteLength: encoded.byteLength, truncated: false };
  }
  let end = cap;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so the cut never splits a multibyte codepoint.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = encoded.subarray(0, end).toString("utf8");
  return {
    text: sliced,
    byteLength: Buffer.byteLength(sliced, "utf8"),
    truncated: true,
  };
}

const IGNORED_COMMAND_HEADS = new Set([
  "echo",
  "printf",
  "cat",
  "head",
  "tail",
  "less",
  "ls",
  "pwd",
  "grep",
  "rg",
  "find",
  "sed",
  "awk",
  "git",
  "true",
  "false",
]);

const DIRECT_TEST_RUNNERS = new Set([
  "vitest",
  "jest",
  "pytest",
  "py.test",
  "mocha",
  "ava",
  "tap",
  "rspec",
  "phpunit",
  "ctest",
  "nosetests",
  "unittest",
]);

function splitCommandSegments(command: string): string[] {
  return command
    .split(/(?:&&|\|\||;|\n)/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token)) {
      index += 1;
      continue;
    }
    if (token === "env" || token === "time" || token === "timeout") {
      index += 1;
      if (token === "timeout" && index < tokens.length && /^\d+[smhd]?$/u.test(tokens[index]!)) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function tokenizeSimple(segment: string): string[] {
  const matches = segment.match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? [];
  return matches.map((token) =>
    (token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token,
  );
}

function segmentIsTestCommand(segment: string): boolean {
  const tokens = stripLeadingEnvAndWrappers(tokenizeSimple(segment));
  if (tokens.length === 0) return false;
  const rawHead = tokens[0]!;
  const head = rawHead.split("/").at(-1)?.toLowerCase() ?? "";
  if (!head || IGNORED_COMMAND_HEADS.has(head)) return false;

  if (DIRECT_TEST_RUNNERS.has(head)) return true;

  const rest = tokens.slice(1).map((token) => token.toLowerCase());
  const first = rest[0] ?? "";
  const second = rest[1] ?? "";

  if (head === "node" || head === "tsx") {
    return rest.includes("--test");
  }
  if (head === "npx" || head === "pnpx" || head === "bunx") {
    return DIRECT_TEST_RUNNERS.has(first) || (first === "tsx" && rest.includes("--test"));
  }
  if (head === "pnpm" || head === "npm" || head === "yarn" || head === "bun") {
    if (first === "test" || first.startsWith("test:")) return true;
    if (first === "run" && (second === "test" || second.startsWith("test:"))) return true;
    if (first === "exec") {
      return DIRECT_TEST_RUNNERS.has(second) || (second === "tsx" && rest.includes("--test"));
    }
    if (head === "pnpm" && (first === "--filter" || first === "-f" || first === "--dir" || first === "-C")) {
      return rest.some((tok) => tok === "test" || tok.startsWith("test:"));
    }
    return false;
  }
  if (head === "cargo" || head === "go" || head === "swift" || head === "dotnet" || head === "mix") {
    return first === "test";
  }
  if (head === "python" || head === "python3") {
    return first === "-m" && (second === "pytest" || second === "unittest");
  }
  if (head === "mvn" || head === "./mvnw" || head === "gradle" || head === "./gradlew") {
    return rest.includes("test");
  }
  if (head === "zig") {
    return first === "build" && second === "test";
  }
  if (head === "make") {
    return rest.includes("test") || rest.includes("check");
  }
  return false;
}

/** Deterministic classifier for workspace test commands invoked via Bash. */
export function isWorkspaceTestCommand(command: string): boolean {
  if (!command.trim()) return false;
  return splitCommandSegments(command).some((segment) => segmentIsTestCommand(segment));
}

/** Deterministic classifier for `git commit` commands invoked via Bash. */
export function isGitCommitCommand(command: string): boolean {
  if (!command.trim()) return false;
  for (const segment of splitCommandSegments(command)) {
    const tokens = stripLeadingEnvAndWrappers(tokenizeSimple(segment));
    const head = tokens[0]?.split("/").at(-1)?.toLowerCase();
    if (head !== "git") continue;
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token === "-C" || token === "-c" || token === "--git-dir" || token === "--work-tree") {
        index += 1;
        continue;
      }
      if (token.startsWith("-")) continue;
      if (token === "commit") return true;
      break;
    }
  }
  return false;
}

/**
 * Captures the current workspace diff using hardened read-only Git, strictly bounded to `maxBytes`.
 * Returns `isGitRepo: false` with empty diff on non-git folders without throwing or mutating git state.
 */
export async function captureWorkspaceGitDiff(
  workspaceRoot: string,
  maxBytes: number = GREEN_PATCH_CHECKPOINT_MAX_BYTES,
): Promise<CapturedWorkspaceDiff> {
  const cap = Math.max(0, Math.floor(maxBytes));
  try {
    const inside = await runHardenedGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"], {
      trust: "read",
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: 4096,
    });
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
      return { diff: "", byteLength: 0, truncated: false, isGitRepo: false };
    }
    const hasHead = await runHardenedGit(workspaceRoot, ["rev-parse", "--verify", "HEAD"], {
      trust: "read",
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: 4096,
    });
    const diffArgs =
      hasHead.exitCode === 0
        ? ["-c", "core.quotepath=false", "diff", "HEAD"]
        : ["-c", "core.quotepath=false", "diff"];
    // Allow reading slightly above cap so truncation is detected deterministically, then slice cleanly to `cap`.
    const runResult = await runHardenedGit(workspaceRoot, diffArgs, {
      trust: "read",
      timeoutMs: GIT_DIFF_TIMEOUT_MS,
      maxOutputBytes: Math.max(cap + 4096, 4096),
    });
    const bounded = boundUtf8Text(runResult.stdout, cap);
    return {
      diff: bounded.text,
      byteLength: bounded.byteLength,
      truncated: runResult.truncated || bounded.truncated,
      isGitRepo: true,
    };
  } catch {
    return { diff: "", byteLength: 0, truncated: false, isGitRepo: false };
  }
}
