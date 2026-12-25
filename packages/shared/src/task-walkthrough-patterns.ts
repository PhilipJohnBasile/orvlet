// Command tagging, exit-code parsing and claim extraction for the task walkthrough
// (specs/task-walkthrough.md). Pure: no I/O, no model.

export type WalkthroughTag = "test" | "lint" | "typecheck" | "build";

export const WALKTHROUGH_TAGS: readonly WalkthroughTag[] = ["test", "lint", "typecheck", "build"];

export const WALKTHROUGH_TAG_LABELS: Readonly<Record<WalkthroughTag, string>> = {
  test: "Tests",
  lint: "Lint",
  typecheck: "Type check",
  build: "Build",
};

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
/** Package-manager options that take a value (`pnpm --filter app test`). */
const VALUED_OPTIONS = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w", "--cwd"]);
/** `<runner> <subcommand>` wrappers whose remaining tokens are the real command. */
const TWO_TOKEN_WRAPPERS = new Set([
  "pnpm exec",
  "pnpm dlx",
  "npm exec",
  "yarn dlx",
  "yarn exec",
  "uv run",
  "poetry run",
  "pipenv run",
  "hatch run",
  "bundle exec",
  "pdm run",
]);
const ONE_TOKEN_WRAPPERS = new Set(["npx", "bunx", "pnpx", "time", "command", "exec", "nice", "sudo", "env", "noglob"]);

const SCRIPT_TAGS: ReadonlyArray<[RegExp, WalkthroughTag]> = [
  [/^(?:t|test|tests|unit|e2e|spec|test[:.-].+)$/u, "test"],
  [/^(?:lint|lint[:.-].+|eslint|oxlint)$/u, "lint"],
  [/^(?:typecheck|type-check|typecheck[:.-].+|check-types|check:types|types|tsc)$/u, "typecheck"],
  [/^(?:build|build[:.-].+|compile)$/u, "build"],
];

const TEST_PROGRAMS = new Set([
  "vitest", "jest", "mocha", "ava", "tap", "pytest", "py.test", "phpunit", "rspec", "ctest", "tox", "nox", "karma", "playwright", "cypress",
]);
const LINT_PROGRAMS = new Set([
  "eslint", "oxlint", "stylelint", "shellcheck", "flake8", "pylint", "rubocop", "swiftlint", "golangci-lint", "ktlint", "hadolint", "markdownlint", "standard", "xo",
]);
const TYPECHECK_PROGRAMS = new Set(["vue-tsc", "mypy", "pyright", "svelte-check", "flow"]);
const BUILD_PROGRAMS = new Set(["webpack", "rollup", "esbuild", "tsup", "ninja", "parcel"]);

/** Splits a shell command into simple-command segments at `&&`, `||`, `;`, `|` and newlines. */
export function splitCommandSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|\n]/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function stripQuotes(token: string): string {
  return token.replace(/^['"]|['"]$/gu, "");
}

function programName(token: string): string {
  const leaf = stripQuotes(token).split("/").pop() ?? token;
  return leaf.toLowerCase();
}

function unwrap(tokens: string[]): string[] {
  let rest = tokens;
  for (let guard = 0; guard < 8 && rest.length > 0; guard += 1) {
    const first = rest[0]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(first)) {
      rest = rest.slice(1);
      continue;
    }
    const pair = `${programName(first)} ${rest[1] ?? ""}`;
    if (TWO_TOKEN_WRAPPERS.has(pair)) {
      rest = rest.slice(2);
      continue;
    }
    if (programName(first) === "timeout") {
      rest = rest.slice(rest[1] && /^\d/u.test(rest[1]) ? 2 : 1);
      continue;
    }
    if (ONE_TOKEN_WRAPPERS.has(programName(first))) {
      rest = rest.slice(1);
      continue;
    }
    break;
  }
  return rest;
}

function tagPackageScript(tokens: string[]): WalkthroughTag | null {
  const manager = programName(tokens[0]!);
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      if (VALUED_OPTIONS.has(token)) index += 1;
      continue;
    }
    args.push(stripQuotes(token));
  }
  let script = args[0];
  if (script === "run" || script === "run-script") script = args[1];
  if (!script) return null;
  if (manager === "bun" && script === "test") return "test";
  for (const [pattern, tag] of SCRIPT_TAGS) {
    if (pattern.test(script.toLowerCase())) return tag;
  }
  return null;
}

function hasToken(tokens: readonly string[], ...values: string[]): boolean {
  return tokens.some((token) => values.includes(stripQuotes(token).toLowerCase()));
}

function tagProgram(tokens: string[]): WalkthroughTag[] {
  const program = programName(tokens[0]!);
  const second = stripQuotes(tokens[1] ?? "").toLowerCase();
  const rest = tokens.slice(1);
  if (TEST_PROGRAMS.has(program)) return ["test"];
  if (LINT_PROGRAMS.has(program)) return ["lint"];
  if (TYPECHECK_PROGRAMS.has(program)) return ["typecheck"];
  if (BUILD_PROGRAMS.has(program)) return ["build"];
  switch (program) {
    case "tsc":
      return hasToken(rest, "--init", "--version", "-v", "--help", "-h") ? [] : ["typecheck"];
    case "node":
    case "tsx":
    case "deno":
      return hasToken(rest, "--test", "test") ? ["test"] : [];
    case "python":
    case "python3":
      return second === "-m" && ["pytest", "unittest"].includes(stripQuotes(tokens[2] ?? "")) ? ["test"] : [];
    case "go":
      return second === "test" ? ["test"] : second === "vet" ? ["lint"] : second === "build" ? ["build"] : [];
    case "cargo":
      if (second === "test" || second === "nextest") return ["test"];
      if (second === "clippy") return ["lint"];
      if (second === "check") return ["typecheck"];
      return second === "build" ? ["build"] : [];
    case "swift":
      return second === "test" ? ["test"] : second === "build" ? ["build"] : [];
    case "xcodebuild":
      return hasToken(rest, "test", "test-without-building") ? ["test"] : ["build"];
    case "dotnet":
      return second === "test" ? ["test"] : second === "build" ? ["build"] : [];
    case "mvn":
    case "mvnw":
      if (hasToken(rest, "test", "verify")) return ["test"];
      return hasToken(rest, "package", "install", "compile") ? ["build"] : [];
    case "gradle":
    case "gradlew":
      if (hasToken(rest, "test", "check")) return ["test"];
      return hasToken(rest, "build", "assemble") ? ["build"] : [];
    case "make":
    case "gmake": {
      const targets = rest.filter((token) => !token.startsWith("-") && !token.includes("="));
      if (targets.some((target) => /^(?:test|tests|check)$/u.test(target))) return ["test"];
      if (targets.some((target) => /^lint$/u.test(target))) return ["lint"];
      return targets.length === 0 || targets.some((target) => /^(?:all|build)$/u.test(target)) ? ["build"] : [];
    }
    case "mix":
    case "rake":
      return hasToken(rest, "test", "spec") ? ["test"] : [];
    case "ruff":
      return second === "check" || second === "" || second.startsWith("-") || second === "." ? ["lint"] : [];
    case "biome":
      return ["check", "lint", "ci"].includes(second) ? ["lint"] : [];
    case "prettier":
      return hasToken(rest, "--check", "-c") ? ["lint"] : [];
    case "vite":
    case "next":
    case "nuxt":
    case "astro":
      return second === "build" ? ["build"] : [];
    case "cmake":
      return hasToken(rest, "--build") ? ["build"] : [];
    case "bazel":
    case "bazelisk":
      return second === "test" ? ["test"] : second === "build" ? ["build"] : [];
    default:
      return [];
  }
}

/** The check tags of a shell command (specs/task-walkthrough.md, "Tags"), in {@link WALKTHROUGH_TAGS} order. */
export function tagWalkthroughCommand(command: string): WalkthroughTag[] {
  const tags = new Set<WalkthroughTag>();
  for (const segment of splitCommandSegments(command)) {
    const tokens = unwrap(segment.split(/\s+/u).filter(Boolean));
    if (tokens.length === 0) continue;
    const first = programName(tokens[0]!);
    if (first === "cd" || first === "echo" || first === "grep" || first === "rg" || first === "cat") continue;
    if (PACKAGE_MANAGERS.has(first)) {
      const tag = tagPackageScript(tokens);
      if (tag) tags.add(tag);
      continue;
    }
    for (const tag of tagProgram(tokens)) tags.add(tag);
  }
  return WALKTHROUGH_TAGS.filter((tag) => tags.has(tag));
}

/**
 * Tags whose check segment feeds a pipe (`pnpm test | tail`): the command's exit code is then the
 * last pipe stage's, not the check's (unless `pipefail` is set).
 */
export function pipedWalkthroughTags(command: string): WalkthroughTag[] {
  if (/\bpipefail\b/u.test(command)) return [];
  const piped = new Set<WalkthroughTag>();
  const parts = command.split(/(&&|\|\||[;\n]|\|)/u);
  for (let index = 0; index < parts.length; index += 2) {
    const segment = parts[index]?.trim();
    if (!segment || parts[index + 1] !== "|") continue;
    for (const tag of tagWalkthroughCommand(segment)) piped.add(tag);
  }
  return WALKTHROUGH_TAGS.filter((tag) => piped.has(tag));
}

const OUTPUT_FAILED: readonly RegExp[] = [
  /^(?:#|ℹ) fail [1-9]/mu,
  /^not ok \d+/mu,
  /\b[1-9]\d* (?:failed|failing)\b/iu,
  /^FAIL\b/mu,
  /test result: FAILED/u,
  /^--- FAIL/mu,
  /\b[1-9]\d* (?:problems?|errors?)\b/iu,
  /error TS\d+/u,
];
const OUTPUT_PASSED: readonly RegExp[] = [
  /^(?:#|ℹ) pass [1-9]\d*$[\s\S]*^(?:#|ℹ) fail 0$/mu,
  /\b\d+ (?:passed|passing)\b/iu,
  /test result: ok\b/u,
  /^ok\s+\S+/mu,
  /^PASS\b/mu,
];

/** Outcome of a check from its recorded output when the exit code cannot tell (known test and lint summaries only). */
export function inferWalkthroughOutcome(output: unknown): "passed" | "failed" | undefined {
  if (typeof output !== "string" || !output.trim()) return undefined;
  if (OUTPUT_FAILED.some((pattern) => pattern.test(output))) return "failed";
  if (OUTPUT_PASSED.some((pattern) => pattern.test(output))) return "passed";
  return undefined;
}

/** The exit code the runtime writes as the first line of a failed command's result (`Exit code N`). */
export function parseWalkthroughExitCode(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const match = /^\s*Exit code (-?\d+)\b/u.exec(text);
  return match ? Number(match[1]) : undefined;
}

// ---- Claims ----

const CLAIM_SUBJECTS: ReadonlyArray<[WalkthroughTag, RegExp]> = [
  ["test", /\b(?:tests?|test suite|specs?|unit tests?|test cases?)\b/u],
  ["lint", /\b(?:lint|linter|linting|eslint|oxlint|clippy|ruff|flake8|pylint|rubocop|swiftlint)\b/u],
  ["typecheck", /\b(?:type ?checks?|type-checks?|typecheck(?:ing|s|ed)?|type errors?|tsc|mypy|pyright|types check)\b/u],
  ["build", /\b(?:builds?|compiles?|compilation|compiled)\b/u],
];

const SUCCESS_WORDS =
  /\b(?:pass(?:es|ed|ing)?|succeed(?:s|ed)?|successful(?:ly)?|green|clean|all good|compiles?|compiled|works|no (?:lint |type |build |compile )?(?:errors?|warnings?|issues|problems|failures))\b/u;

const HEDGE_OR_NEGATION =
  /\b(?:not|never|no longer|fail(?:s|ed|ing|ure|ures)?|broken|couldn't|could not|unable|cannot|can't|didn't|did not|haven't|have not|hasn't|won't|wasn't|weren't|isn't|aren't|without running|skipped|should|might|may|would|expect|expects|hopefully|probably|once|if|unless|need to|needs to|please|you can|try|to verify|to confirm)\b|n't\b/u;

/** Successful-with-zero-failures phrases that must not read as a failure ("12 passed, 0 failed"). */
const ZERO_FAILURES = /\b(?:0|zero|no) (?:failed|failures?|failing|errors?)\b/gu;
const NO_ERRORS = /\bno (?:lint |type |build |compile )?(?:errors?|warnings?|issues|problems|failures)\b/u;
/** Clause boundaries: a failure in one clause ("fixed the failing test") does not negate the next ("and now all tests pass"). */
const CLAUSE_BOUNDARY = /[,;:()]|\s(?:and|but|although|though|while|after|because|since|so|then)\s/u;

function splitSentences(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((sentence) =>
      sentence
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "")
        .replace(/[*_`]/gu, "")
        .trim(),
    )
    .filter((sentence) => sentence.length > 0);
}

export interface WalkthroughClaimCandidate {
  tag: WalkthroughTag;
  sentence: string;
}

export const WALKTHROUGH_MAX_CLAIMS = 12;
const MAX_CLAIM_SENTENCE = 240;

function subjectsOf(clause: string): WalkthroughTag[] {
  return CLAIM_SUBJECTS.filter(([, subject]) => subject.test(clause)).map(([tag]) => tag);
}

/** Tags a sentence claims succeeded: per clause, with a subject-only clause joined to the next ("lint and tests pass"). */
function claimedTags(sentence: string): WalkthroughTag[] {
  const clauses = sentence
    .toLowerCase()
    .split(CLAUSE_BOUNDARY)
    .map((clause) => clause.replace(ZERO_FAILURES, " ok ").trim())
    .filter(Boolean);
  const claimed = new Set<WalkthroughTag>();
  let pending: WalkthroughTag[] = [];
  for (const clause of clauses) {
    const negated = HEDGE_OR_NEGATION.test(clause);
    const successful = SUCCESS_WORDS.test(clause) || NO_ERRORS.test(clause);
    const subjects = subjectsOf(clause);
    if (successful && !negated) {
      for (const tag of [...pending, ...subjects]) claimed.add(tag);
      pending = [];
    } else {
      pending = !successful && !negated ? subjects : [];
    }
  }
  return WALKTHROUGH_TAGS.filter((tag) => claimed.has(tag));
}

/** Sentences of the agent's final answer that claim a check succeeded, one per tag and sentence. */
export function extractWalkthroughClaims(text: string): WalkthroughClaimCandidate[] {
  const claims: WalkthroughClaimCandidate[] = [];
  for (const sentence of splitSentences(text)) {
    if (sentence.endsWith("?")) continue;
    for (const tag of claimedTags(sentence)) {
      claims.push({ tag, sentence: sentence.slice(0, MAX_CLAIM_SENTENCE) });
      if (claims.length >= WALKTHROUGH_MAX_CLAIMS) return claims;
    }
  }
  return claims;
}
