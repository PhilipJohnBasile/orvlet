import { extractJsonObjectWithKey } from "./change-review.js";

// /boost (specs/multi-agent-commands.md, "/boost"): the boost section of an attempt set — checks the
// user confirmed, their results per attempt and the comparing review — with request validation, the
// attempt prompt, check detection from project files and the reviewer's answer parser. Pure.

export const BOOST_MAX_CHECKS = 4;
export const BOOST_MAX_CHECK_COMMAND_CHARS = 2_000;
export const BOOST_MAX_CHECK_LABEL_CHARS = 80;
export const BOOST_DEFAULT_CHECK_TIMEOUT_SECONDS = 300;
export const BOOST_MIN_CHECK_TIMEOUT_SECONDS = 10;
export const BOOST_MAX_CHECK_TIMEOUT_SECONDS = 1_800;
export const BOOST_CHECK_OUTPUT_TAIL_CHARS = 4_000;
export const BOOST_MAX_SUGGESTED_CHECKS = 8;
export const BOOST_REVIEW_QUERY_SOURCE = "boost_review";
export const BOOST_REVIEW_MAX_PATCH_CHARS_PER_ATTEMPT = 12_000;
export const BOOST_REVIEW_MAX_PATCH_CHARS_TOTAL = 40_000;
export const BOOST_REVIEW_CHECK_OUTPUT_CHARS = 1_500;
export const BOOST_REVIEW_SUMMARY_MAX_CHARS = 2_000;
export const BOOST_REVIEW_ASSESSMENT_MAX_CHARS = 1_000;
export const BOOST_REVIEW_MAX_OUTPUT_TOKENS = 4_096;
export const BOOST_REVIEW_TIMEOUT_MS = 10 * 60_000;
const BOOST_REVIEW_MAX_ANSWER_CHARS = 100_000;

export interface BoostCheck {
  /** Short name shown next to the result ("test", "lint"). */
  label: string;
  /** Shell command run in the attempt's worktree inside the command sandbox. */
  command: string;
}

export interface BoostRequest {
  /** The task as the user wrote it (the attempts receive it with the checks appended). */
  task: string;
  checks: BoostCheck[];
  checkTimeoutSeconds?: number;
}

/**
 * `unjudged`: the check's toolchain is missing (a program it starts is not installed, or the shell
 * answered "command not found", exit 127), so it says nothing about the attempt — never a pass.
 */
export type BoostCheckStatus = "passed" | "failed" | "timed-out" | "unjudged" | "unavailable" | "stopped";

export interface BoostCheckResult extends BoostCheck {
  status: BoostCheckStatus;
  exitCode?: number | null;
  /** Last characters of the interleaved output. */
  outputTail?: string;
  durationMs?: number;
  /** Why the check could not run (`unavailable`, `stopped`). */
  error?: string;
}

/** Whether an attempt's checks still have to run (`pending`), run (`running`) or are finished. */
export type BoostAttemptCheckStatus = "pending" | "running" | "done";
export const ATTEMPT_BOOST_ACTIVE_CHECK_STATUSES: readonly BoostAttemptCheckStatus[] = ["pending", "running"];

export type BoostReviewStatus = "running" | "done" | "failed" | "stopped";

export interface BoostAssessment {
  attemptId: string;
  assessment: string;
}

export interface BoostReview {
  status: BoostReviewStatus;
  recommendedAttemptId?: string;
  summary?: string;
  assessments?: BoostAssessment[];
  /** For example why a recommendation was discarded. */
  note?: string;
  error?: string;
  model?: { providerId: string; modelId: string };
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
  startedAt?: number;
  finishedAt?: number;
}

export interface BoostState {
  task: string;
  checks: BoostCheck[];
  checkTimeoutSeconds: number;
  review?: BoostReview;
}

export type BoostValidation<T> = { ok: true; value: T } | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runtime validation of the `boost` part of a create request. */
export function validateBoostRequest(input: unknown, prompt: string): BoostValidation<BoostState> {
  if (!isRecord(input)) return { ok: false, message: "The boost settings are not valid." };
  const task = typeof input.task === "string" && input.task.trim() ? input.task : prompt;
  if (!Array.isArray(input.checks) || input.checks.length > BOOST_MAX_CHECKS) {
    return { ok: false, message: `Choose at most ${BOOST_MAX_CHECKS} checks.` };
  }
  const checks: BoostCheck[] = [];
  for (const [index, raw] of input.checks.entries()) {
    if (!isRecord(raw) || typeof raw.command !== "string" || !raw.command.trim()) {
      return { ok: false, message: `Check ${index + 1} has no command.` };
    }
    const command = raw.command.trim();
    if (command.length > BOOST_MAX_CHECK_COMMAND_CHARS) {
      return { ok: false, message: `Check ${index + 1} is longer than ${BOOST_MAX_CHECK_COMMAND_CHARS.toLocaleString("en-US")} characters.` };
    }
    if (command.includes("\n") || command.includes("\r") || command.includes("\u0000")) {
      return { ok: false, message: `Check ${index + 1} must be one line.` };
    }
    const label = (typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : command).slice(0, BOOST_MAX_CHECK_LABEL_CHARS);
    if (checks.some((check) => check.command === command)) continue;
    checks.push({ label, command });
  }
  const timeout = input.checkTimeoutSeconds;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < BOOST_MIN_CHECK_TIMEOUT_SECONDS ||
      timeout > BOOST_MAX_CHECK_TIMEOUT_SECONDS)
  ) {
    return {
      ok: false,
      message: `The check timeout must be between ${BOOST_MIN_CHECK_TIMEOUT_SECONDS} and ${BOOST_MAX_CHECK_TIMEOUT_SECONDS} seconds.`,
    };
  }
  return {
    ok: true,
    value: { task, checks, checkTimeoutSeconds: timeout ?? BOOST_DEFAULT_CHECK_TIMEOUT_SECONDS },
  };
}

/** The first message every attempt of a boost receives: the task, then the checks. */
export function buildBoostAttemptPrompt(task: string, checks: readonly BoostCheck[]): string {
  const body = task.trim();
  if (checks.length === 0) {
    return `${body}\n\nOrvlet compares several attempts at this task. Verify your change with the project's own checks before you finish, and keep it focused on the task.`;
  }
  return [
    body,
    "",
    "When you finish, Orvlet runs these checks in this worktree and compares the attempts:",
    ...checks.map((check) => `- ${check.command}`),
    "Run them yourself before you finish and make them pass. Keep the change focused on the task.",
  ].join("\n");
}

/** The last `limit` characters of `output`, marked when cut. */
export function tailText(output: string, limit: number): string {
  if (output.length <= limit) return output;
  return `…${output.slice(output.length - limit + 1)}`;
}

// ---- Check detection (read-only; the Host passes the files it read) ----

export interface BoostCheckSuggestion extends BoostCheck {
  /** Where it came from: "package.json", "Cargo.toml", "recipe fix-tests", … */
  source: string;
  /** Test, lint and typecheck suggestions are preselected (the first of each kind). */
  kind: "test" | "lint" | "typecheck" | "other";
}

export interface BoostProjectFiles {
  /** Text of `package.json`, when present. */
  packageJson?: string;
  /** File names present in the project root. */
  rootFiles: readonly string[];
  /** Text of `Makefile`, when present. */
  makefile?: string;
  /** Success checks of valid project recipes. */
  recipeChecks?: ReadonlyArray<{ recipeId: string; title: string; command: string }>;
}

const NPM_PLACEHOLDER_TEST = /no test specified/iu;

function packageManagerOf(packageJson: Record<string, unknown>, rootFiles: readonly string[]): string {
  const declared = typeof packageJson.packageManager === "string" ? packageJson.packageManager.split("@")[0]!.trim() : "";
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;
  if (rootFiles.includes("pnpm-lock.yaml")) return "pnpm";
  if (rootFiles.includes("yarn.lock")) return "yarn";
  if (rootFiles.includes("bun.lock") || rootFiles.includes("bun.lockb")) return "bun";
  return "npm";
}

function scriptCommand(manager: string, script: string): string {
  if (manager === "npm") return script === "test" ? "npm test" : `npm run ${script}`;
  if (manager === "yarn") return `yarn ${script}`;
  if (manager === "bun") return `bun run ${script}`;
  return `pnpm ${script}`;
}

/** The project's checks, most useful first, at most BOOST_MAX_SUGGESTED_CHECKS. */
export function detectBoostChecks(files: BoostProjectFiles): BoostCheckSuggestion[] {
  const out: BoostCheckSuggestion[] = [];
  const add = (suggestion: BoostCheckSuggestion) => {
    if (!out.some((existing) => existing.command === suggestion.command)) out.push(suggestion);
  };
  if (files.packageJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(files.packageJson);
    } catch {
      parsed = undefined;
    }
    if (isRecord(parsed) && isRecord(parsed.scripts)) {
      const scripts = parsed.scripts;
      const manager = packageManagerOf(parsed, files.rootFiles);
      const has = (name: string) => typeof scripts[name] === "string" && (scripts[name] as string).trim().length > 0;
      if (has("test") && !NPM_PLACEHOLDER_TEST.test(scripts.test as string)) {
        add({ label: "test", command: scriptCommand(manager, "test"), source: "package.json", kind: "test" });
      }
      for (const name of ["typecheck", "type-check", "check-types"]) {
        if (has(name)) {
          add({ label: "typecheck", command: scriptCommand(manager, name), source: "package.json", kind: "typecheck" });
          break;
        }
      }
      if (has("lint")) add({ label: "lint", command: scriptCommand(manager, "lint"), source: "package.json", kind: "lint" });
    }
  }
  const root = new Set(files.rootFiles);
  if (root.has("Cargo.toml")) add({ label: "test", command: "cargo test", source: "Cargo.toml", kind: "test" });
  if (root.has("go.mod")) add({ label: "test", command: "go test ./...", source: "go.mod", kind: "test" });
  if (root.has("Package.swift")) add({ label: "test", command: "swift test", source: "Package.swift", kind: "test" });
  if (root.has("pyproject.toml") || root.has("pytest.ini")) {
    add({ label: "test", command: "python -m pytest", source: root.has("pytest.ini") ? "pytest.ini" : "pyproject.toml", kind: "test" });
  }
  if (files.makefile !== undefined && /^test\s*:/mu.test(files.makefile)) {
    add({ label: "test", command: "make test", source: "Makefile", kind: "test" });
  }
  for (const recipe of files.recipeChecks ?? []) {
    const command = recipe.command.trim();
    if (!command || command.length > BOOST_MAX_CHECK_COMMAND_CHARS || /[\r\n]/u.test(command)) continue;
    add({ label: recipe.title.slice(0, BOOST_MAX_CHECK_LABEL_CHARS), command, source: `recipe ${recipe.recipeId}`, kind: "other" });
  }
  return out.slice(0, BOOST_MAX_SUGGESTED_CHECKS);
}

/** What the Boost dialog shows before Start (IAttemptService.detectBoostChecks). */
export interface BoostCheckDetection {
  suggestions: BoostCheckSuggestion[];
  /** The sandbox the checks run in ("Workspace write · network off"), or why they cannot run. */
  sandbox: { ok: true; label: string } | { ok: false; reason: string };
  /** Checks run only in a trusted folder (specs/tool-approvals.md, "Folder trust"). */
  trusted: boolean;
}

/** Commands preselected in the dialog: the first test, lint and typecheck suggestion. */
export function preselectBoostChecks(suggestions: readonly BoostCheckSuggestion[]): string[] {
  const picked: string[] = [];
  for (const kind of ["test", "typecheck", "lint"] as const) {
    const first = suggestions.find((suggestion) => suggestion.kind === kind);
    if (first) picked.push(first.command);
  }
  return picked.slice(0, BOOST_MAX_CHECKS);
}

// ---- Review answer ----

export type BoostReviewAnswer =
  | { ok: true; recommendation: number | null; summary: string; assessments: Array<{ attempt: number; assessment: string }> }
  | { ok: false; error: string };

/**
 * Parses the comparing reviewer's answer: one JSON object `{ recommendation, summary, attempts }`.
 * Think blocks and one code fence are removed; prose around exactly one fenced block is tolerated.
 */
export function parseBoostReviewAnswer(answer: string, attemptCount: number): BoostReviewAnswer {
  if (typeof answer !== "string") return { ok: false, error: "The answer is not text." };
  if (answer.length > BOOST_REVIEW_MAX_ANSWER_CHARS) return { ok: false, error: "The answer is too long." };
  let text = answer.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/giu, "").trim();
  const withoutThinking = text;
  const whole = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/iu.exec(text);
  if (whole) text = whole[1]!.trim();
  else if (!text.startsWith("{")) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)\n?```/giu)];
    if (blocks.length === 1) text = blocks[0]![1]!.trim();
  }
  if (!text.startsWith("{") || !text.endsWith("}")) {
    const trailing = extractJsonObjectWithKey(withoutThinking, "recommendation");
    if (!trailing) return { ok: false, error: "The answer is not a single JSON object." };
    text = trailing;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The answer is not valid JSON." };
  }
  if (!isRecord(raw)) return { ok: false, error: "The answer is not an object." };
  const recommendationRaw = raw.recommendation;
  let recommendation: number | null;
  if (recommendationRaw === null || recommendationRaw === undefined) recommendation = null;
  else if (typeof recommendationRaw === "number" && Number.isInteger(recommendationRaw) && recommendationRaw >= 1 && recommendationRaw <= attemptCount) {
    recommendation = recommendationRaw;
  } else if (typeof recommendationRaw === "string" && /^\s*(?:attempt\s*)?(\d+)\s*$/iu.test(recommendationRaw)) {
    const value = Number(/(\d+)/u.exec(recommendationRaw)![1]);
    if (value < 1 || value > attemptCount) return { ok: false, error: "The recommendation names no attempt of this set." };
    recommendation = value;
  } else return { ok: false, error: "The recommendation names no attempt of this set." };
  if (typeof raw.summary !== "string" || !raw.summary.trim()) return { ok: false, error: 'The answer has no "summary".' };
  const assessments: Array<{ attempt: number; assessment: string }> = [];
  if (Array.isArray(raw.attempts)) {
    for (const entry of raw.attempts) {
      if (!isRecord(entry)) continue;
      const attempt = typeof entry.attempt === "number" ? entry.attempt : Number(entry.attempt);
      if (!Number.isInteger(attempt) || attempt < 1 || attempt > attemptCount) continue;
      if (typeof entry.assessment !== "string" || !entry.assessment.trim()) continue;
      if (assessments.some((existing) => existing.attempt === attempt)) continue;
      assessments.push({ attempt, assessment: entry.assessment.trim().slice(0, BOOST_REVIEW_ASSESSMENT_MAX_CHARS) });
    }
  }
  return {
    ok: true,
    recommendation,
    summary: raw.summary.trim().slice(0, BOOST_REVIEW_SUMMARY_MAX_CHARS),
    assessments: assessments.sort((left, right) => left.attempt - right.attempt),
  };
}

export const BOOST_CHECK_STATUS_LABELS: Readonly<Record<BoostCheckStatus, string>> = {
  passed: "passed",
  failed: "failed",
  "timed-out": "timed out",
  unjudged: "not judged (toolchain missing)",
  unavailable: "could not run",
  stopped: "stopped",
};

// ---- Check ranking (row 1710; specs/multi-agent-commands.md, "Check ranking") ----

/** The shell's exit status for "command not found". */
export const CHECK_COMMAND_NOT_FOUND_EXIT = 127;

/** What a set's checks say about one attempt. */
export type AttemptCheckVerdict = "passed" | "failed" | "unjudged" | "not-checked";

export const ATTEMPT_CHECK_VERDICT_LABELS: Readonly<Record<AttemptCheckVerdict, string>> = {
  passed: "Checks passed",
  failed: "Checks failed",
  unjudged: "Not judged",
  "not-checked": "Not checked",
};

/** The attempt's change when its checks ran, so a later edit cannot inherit their verdict. */
export interface AttemptCheckedChange {
  files: number;
  added: number;
  removed: number;
  patchHash: string;
}

export interface AttemptCheckRank {
  attemptId: string;
  index: number;
  /** 1-based position: passing attempts first, the smallest change first among equals. */
  rank: number;
  verdict: AttemptCheckVerdict;
  /** Lines added plus removed by the change that was checked. */
  changedLines?: number;
  changedFiles?: number;
  reason: string;
}

export interface RankAttemptInput {
  attemptId: string;
  index: number;
  status: string;
  checkStatus?: BoostAttemptCheckStatus;
  checks?: readonly BoostCheckResult[];
  checkedChange?: AttemptCheckedChange;
}

const VERDICT_ORDER: Record<AttemptCheckVerdict, number> = { passed: 0, unjudged: 1, failed: 2, "not-checked": 3 };

/**
 * Orders a set's attempts by their check results (pure). `currentPatchHash` is the attempt's patch now
 * (from the compare snapshot); when it differs from the checked change, the attempt changed after its
 * checks and is not judged. Ties: an attempt that changed something before one that changed nothing,
 * then fewer changed lines, fewer files, the attempt number.
 */
export function rankAttemptsByChecks(
  attempts: readonly RankAttemptInput[],
  currentPatchHash: (attemptId: string) => string | undefined = () => undefined,
): AttemptCheckRank[] {
  const judged = attempts.map((attempt) => {
    const checks = attempt.checks ?? [];
    const change = attempt.checkedChange;
    const current = currentPatchHash(attempt.attemptId);
    let verdict: AttemptCheckVerdict;
    let reason: string;
    if (attempt.checkStatus !== "done" || checks.length === 0) {
      verdict = "not-checked";
      reason = attempt.checkStatus === "pending" || attempt.checkStatus === "running" ? "Its checks have not finished." : "Its checks did not run.";
    } else if (checks.some((check) => check.status === "failed" || check.status === "timed-out")) {
      const failed = checks.filter((check) => check.status === "failed" || check.status === "timed-out");
      verdict = "failed";
      reason = `${failed.length} of ${checks.length} ${checks.length === 1 ? "check" : "checks"} failed.`;
    } else if (checks.some((check) => check.status !== "passed")) {
      verdict = "unjudged";
      const missing = checks.filter((check) => check.status === "unjudged");
      reason = missing.length > 0 ? "A check's toolchain is missing, so it could not judge this attempt." : "A check could not run, so it could not judge this attempt.";
    } else if (change && current !== undefined && current !== change.patchHash) {
      verdict = "unjudged";
      reason = "The attempt changed after its checks ran.";
    } else {
      verdict = "passed";
      reason = `All ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed.`;
    }
    const changedLines = change ? change.added + change.removed : undefined;
    return { attempt, verdict, reason, changedLines, changedFiles: change?.files };
  });
  judged.sort((left, right) => {
    const byVerdict = VERDICT_ORDER[left.verdict] - VERDICT_ORDER[right.verdict];
    if (byVerdict !== 0) return byVerdict;
    const leftEmpty = (left.changedFiles ?? 0) === 0 ? 1 : 0;
    const rightEmpty = (right.changedFiles ?? 0) === 0 ? 1 : 0;
    if (leftEmpty !== rightEmpty) return leftEmpty - rightEmpty;
    const lines = (left.changedLines ?? Number.MAX_SAFE_INTEGER) - (right.changedLines ?? Number.MAX_SAFE_INTEGER);
    if (lines !== 0) return lines;
    const files = (left.changedFiles ?? Number.MAX_SAFE_INTEGER) - (right.changedFiles ?? Number.MAX_SAFE_INTEGER);
    return files !== 0 ? files : left.attempt.index - right.attempt.index;
  });
  return judged.map((item, position) => ({
    attemptId: item.attempt.attemptId,
    index: item.attempt.index,
    rank: position + 1,
    verdict: item.verdict,
    ...(item.changedLines !== undefined ? { changedLines: item.changedLines } : {}),
    ...(item.changedFiles !== undefined ? { changedFiles: item.changedFiles } : {}),
    reason: item.changedFiles === 0 && item.verdict === "passed" ? `${item.reason} It changed nothing.` : item.reason,
  }));
}
