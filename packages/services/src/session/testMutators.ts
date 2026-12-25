import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import {
  findMatchingToken,
  findStatementEnd,
  isStatementBoundary,
  lexJsTokens,
  lineNumberAt,
} from "./testGuardLexer.js";

export interface Mutation {
  mutator: "flip-comparison" | "change-constant" | "drop-return";
  line: number;
  original: string;
  mutated: string;
}

type Rule = { mutator: Mutation["mutator"]; pattern: RegExp; replace: (match: string, ...groups: string[]) => string };

const RULES: Rule[] = [
  { mutator: "flip-comparison", pattern: /===/, replace: () => "!==" },
  { mutator: "flip-comparison", pattern: /!==/, replace: () => "===" },
  { mutator: "flip-comparison", pattern: />=/, replace: () => "<" },
  { mutator: "flip-comparison", pattern: /<=/, replace: () => ">" },
  { mutator: "flip-comparison", pattern: /(?<![=<>!-])>(?![=>])/, replace: () => "<=" },
  { mutator: "flip-comparison", pattern: /(?<![=<>!])<(?![=<])/, replace: () => ">=" },
  { mutator: "change-constant", pattern: /(?<![\w."'])(\d+)(?![\w."'])/, replace: (_m, n) => String(Number(n) + 1) },
  { mutator: "drop-return", pattern: /\breturn\s+[^;]+;/, replace: () => "return;" },
];

function isComment(line: string): boolean {
  return /^\s*(\/\/|\*|\/\*|#)/.test(line);
}

/** Deterministic, source-ordered single-line mutations of `content`. */
export function enumerateMutations(content: string): Mutation[] {
  const out: Mutation[] = [];
  content.split("\n").forEach((line, index) => {
    if (isComment(line)) return;
    for (const rule of RULES) {
      if (!rule.pattern.test(line)) continue;
      const mutated = line.replace(rule.pattern, rule.replace);
      if (mutated !== line) out.push({ mutator: rule.mutator, line: index + 1, original: line, mutated });
    }
  });
  return out;
}

export function applyMutation(content: string, mutation: Mutation): string {
  const lines = content.split("\n");
  lines[mutation.line - 1] = mutation.mutated;
  return lines.join("\n");
}

export type GuardKind = "if-throw" | "if-return" | "assert-call" | "guard-else";

export interface GuardMutant {
  id: string;
  mutator: "ast-guard-neutralize";
  guardKind: GuardKind;
  line: number;
  endLine: number;
  start: number;
  end: number;
  original: string;
  mutated: string;
  originalSha256: string;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function preserveLineCount(original: string, replacement: string): string {
  const newlines = (original.match(/\n/g) ?? []).length;
  return newlines > 0 ? `${replacement}${"\n".repeat(newlines)}` : replacement;
}

/**
 * AST/Structural Unfalsifiable-Guard Mutator: locates defensive guard/validation branches
 * (`if (...) throw/return`, `assert(...)` / `invariant(...)` calls, and Swift `guard ... else`
 * statements) using zero-dependency structural parsing and emits single-guard neutralized mutants
 * bound to the original SHA-256 digest.
 */
export function enumerateGuardMutants(content: string, fileName = "source.ts"): GuardMutant[] {
  const originalSha256 = sha256Hex(content);
  const out: GuardMutant[] = [];
  if (fileName.endsWith(".swift")) {
    const lines = content.split("\n");
    let offset = 0;
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      const match = /^\s*guard\b.+\belse\s*\{.*\}\s*$/u.exec(lineText);
      if (match) {
        const start = offset;
        const end = offset + lineText.length;
        out.push({
          id: `guard:${i + 1}:${start}`,
          mutator: "ast-guard-neutralize",
          guardKind: "guard-else",
          line: i + 1,
          endLine: i + 1,
          start,
          end,
          original: lineText,
          mutated: "/* guard neutralized */",
          originalSha256,
        });
      }
      offset += lineText.length + 1;
    }
    return out;
  }

  const tokens = lexJsTokens(content);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!isStatementBoundary(tokens, i, content)) continue;

    // 1. `if (<cond>) { throw|return ... }` or `if (<cond>) throw|return ...;` without `else`.
    if (tok.kind === "ident" && tok.text === "if" && tokens[i + 1]?.text === "(") {
      const closeParen = findMatchingToken(tokens, i + 1, "(", ")");
      if (closeParen < 0 || closeParen + 1 >= tokens.length) continue;
      const bodyStart = closeParen + 1;
      const bodyTok = tokens[bodyStart]!;
      let guardKind: "if-throw" | "if-return" | null = null;
      let endIdx = -1;
      if (bodyTok.kind === "punct" && bodyTok.text === "{") {
        const closeBrace = findMatchingToken(tokens, bodyStart, "{", "}");
        if (closeBrace < 0) continue;
        const innerFirst = tokens[bodyStart + 1];
        if (innerFirst && innerFirst.kind === "ident" && (innerFirst.text === "throw" || innerFirst.text === "return")) {
          const innerEnd = findStatementEnd(tokens, bodyStart + 1, content);
          if (innerEnd === closeBrace - 1) {
            guardKind = innerFirst.text === "throw" ? "if-throw" : "if-return";
            endIdx = closeBrace;
          }
        }
      } else if (bodyTok.kind === "ident" && (bodyTok.text === "throw" || bodyTok.text === "return")) {
        guardKind = bodyTok.text === "throw" ? "if-throw" : "if-return";
        endIdx = findStatementEnd(tokens, bodyStart, content);
      }
      if (guardKind && endIdx >= bodyStart) {
        const nextTok = tokens[endIdx + 1];
        if (nextTok?.kind === "ident" && nextTok.text === "else") continue;
        const start = tok.start;
        const end = tokens[endIdx]!.end;
        const original = content.slice(start, end);
        const line = lineNumberAt(content, start);
        const endLine = lineNumberAt(content, end);
        out.push({
          id: `guard:${line}:${start}`,
          mutator: "ast-guard-neutralize",
          guardKind,
          line,
          endLine,
          start,
          end,
          original,
          mutated: preserveLineCount(original, "/* guard neutralized */"),
          originalSha256,
        });
        i = endIdx;
        continue;
      }
    }

    // 2. Assertion expression statements: `assert(...)`, `assert.<fn>(...)`, `invariant(...)`, `expect(...)`.
    if (tok.kind === "ident" && (tok.text === "assert" || tok.text === "invariant" || tok.text === "expect")) {
      let callOpen = -1;
      if (tokens[i + 1]?.text === "(") {
        callOpen = i + 1;
      } else if (
        (tok.text === "assert" || tok.text === "expect") &&
        tokens[i + 1]?.text === "." &&
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 3]?.text === "("
      ) {
        callOpen = i + 3;
      }
      if (callOpen > 0) {
        const callClose = findMatchingToken(tokens, callOpen, "(", ")");
        if (callClose > 0) {
          const endIdx = tokens[callClose + 1]?.text === ";" ? callClose + 1 : callClose;
          const start = tok.start;
          const end = tokens[endIdx]!.end;
          const original = content.slice(start, end);
          const line = lineNumberAt(content, start);
          const endLine = lineNumberAt(content, end);
          out.push({
            id: `guard:${line}:${start}`,
            mutator: "ast-guard-neutralize",
            guardKind: "assert-call",
            line,
            endLine,
            start,
            end,
            original,
            mutated: preserveLineCount(original, "/* guard neutralized */"),
            originalSha256,
          });
          i = endIdx;
        }
      }
    }
  }
  return out;
}

/** Applies a single guard mutant after verifying `content` matches `mutant.originalSha256`. */
export function applyGuardMutant(content: string, mutant: GuardMutant): string {
  const actualSha = sha256Hex(content);
  if (actualSha !== mutant.originalSha256) {
    throw new Error(`hash mismatch before applying guard mutant ${mutant.id}: expected ${mutant.originalSha256}, got ${actualSha}`);
  }
  return `${content.slice(0, mutant.start)}${mutant.mutated}${content.slice(mutant.end)}`;
}

export type TwoStageClassification = "killed" | "survived" | "compile_error" | "timeout";

export interface StageExecResult {
  passed: boolean;
  timedOut: boolean;
  exitCode: number | null;
  detail?: string;
}

export interface TwoStageMutantOutcome {
  classification: TwoStageClassification;
  stage1CompilePassed: boolean;
  stage2AssertPassed: boolean | null;
  timedOut: boolean;
  countsAsKill: boolean;
  exitCode: number | null;
  detail: string;
}

export function execStageCommand(cwd: string, command: readonly string[], timeoutMs: number): Promise<StageExecResult> {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    execFile(command[0]!, command.slice(1), { cwd, env, timeout: timeoutMs, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      if (!error) return resolve({ passed: true, timedOut: false, exitCode: 0, detail: "" });
      const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
      const timedOut = Boolean(err.killed || err.signal === "SIGTERM" || err.code === "ETIMEDOUT");
      const exitCode = typeof err.code === "number" ? err.code : null;
      const detail = `${stderr || stdout || err.message}`.trim().slice(0, 400);
      resolve({ passed: false, timedOut, exitCode, detail });
    });
  });
}

/**
 * Two-Stage Sandbox Mutation (`compile` vs `assert`):
 * Stage 1 compiles/type-checks the mutated target; compile errors and timeouts never count as kills.
 * Stage 2 runs test assertions only when Stage 1 passed; only Stage-1-pass + Stage-2-fail counts as killed.
 */
export async function evaluateTwoStageCandidate(options: {
  runCompile: () => Promise<StageExecResult>;
  runAssert: () => Promise<StageExecResult>;
}): Promise<TwoStageMutantOutcome> {
  const stage1 = await options.runCompile();
  if (stage1.timedOut) {
    return { classification: "timeout", stage1CompilePassed: false, stage2AssertPassed: null, timedOut: true, countsAsKill: false, exitCode: stage1.exitCode, detail: stage1.detail ?? "stage 1 compile timed out" };
  }
  if (!stage1.passed) {
    return { classification: "compile_error", stage1CompilePassed: false, stage2AssertPassed: null, timedOut: false, countsAsKill: false, exitCode: stage1.exitCode, detail: stage1.detail ?? "stage 1 compile failed" };
  }
  const stage2 = await options.runAssert();
  if (stage2.timedOut) {
    return { classification: "timeout", stage1CompilePassed: true, stage2AssertPassed: false, timedOut: true, countsAsKill: false, exitCode: stage2.exitCode, detail: stage2.detail ?? "stage 2 assert timed out" };
  }
  if (!stage2.passed) {
    return { classification: "killed", stage1CompilePassed: true, stage2AssertPassed: false, timedOut: false, countsAsKill: true, exitCode: stage2.exitCode, detail: stage2.detail ?? "stage 2 assertion failed" };
  }
  return { classification: "survived", stage1CompilePassed: true, stage2AssertPassed: true, timedOut: false, countsAsKill: false, exitCode: stage2.exitCode, detail: "all assertions passed" };
}

export interface GuardAuditEntry { mutant: GuardMutant; outcome: TwoStageMutantOutcome }
export interface GuardAuditReport {
  status: "completed" | "baseline-failed" | "no-guards";
  file: string;
  originalSha256: string;
  restoredSha256: string;
  total: number;
  killed: number;
  unfalsifiableGuards: GuardAuditEntry[];
  compileErrors: GuardAuditEntry[];
  timeouts: GuardAuditEntry[];
  score: number | null;
}

/**
 * Runs an AST guard-neutralization audit over `targetFile` with hash-verified backup/restore in `finally`
 * and two-stage (`compile` vs `assert`) classification.
 */
export async function runGuardMutationAudit(options: {
  targetFile: string;
  cwd: string;
  compileCommand?: readonly [string, ...string[]];
  testCommand: readonly [string, ...string[]];
  timeoutMs?: number;
  maxMutants?: number;
  runStage?: (stage: "compile" | "assert") => Promise<StageExecResult>;
}): Promise<GuardAuditReport> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxMutants = options.maxMutants ?? 24;
  const original = await readFile(options.targetFile, "utf8");
  const originalSha256 = sha256Hex(original);
  const runCompile = options.runStage
    ? () => options.runStage!("compile")
    : options.compileCommand
      ? () => execStageCommand(options.cwd, options.compileCommand!, timeoutMs)
      : async () => ({ passed: true, timedOut: false, exitCode: 0 });
  const runAssert = options.runStage
    ? () => options.runStage!("assert")
    : () => execStageCommand(options.cwd, options.testCommand, timeoutMs);

  const baseline = await evaluateTwoStageCandidate({ runCompile, runAssert });
  if (baseline.classification !== "survived") {
    return { status: "baseline-failed", file: options.targetFile, originalSha256, restoredSha256: originalSha256, total: 0, killed: 0, unfalsifiableGuards: [], compileErrors: [], timeouts: [], score: null };
  }

  const guards = enumerateGuardMutants(original, options.targetFile).slice(0, maxMutants);
  if (guards.length === 0) {
    return { status: "no-guards", file: options.targetFile, originalSha256, restoredSha256: originalSha256, total: 0, killed: 0, unfalsifiableGuards: [], compileErrors: [], timeouts: [], score: null };
  }

  let killed = 0;
  const unfalsifiableGuards: GuardAuditEntry[] = [];
  const compileErrors: GuardAuditEntry[] = [];
  const timeouts: GuardAuditEntry[] = [];

  try {
    for (const mutant of guards) {
      await writeFile(options.targetFile, applyGuardMutant(original, mutant), "utf8");
      try {
        const outcome = await evaluateTwoStageCandidate({ runCompile, runAssert });
        if (outcome.classification === "killed") killed += 1;
        else if (outcome.classification === "survived") unfalsifiableGuards.push({ mutant, outcome });
        else if (outcome.classification === "compile_error") compileErrors.push({ mutant, outcome });
        else timeouts.push({ mutant, outcome });
      } finally {
        await writeFile(options.targetFile, original, "utf8");
      }
    }
  } finally {
    await writeFile(options.targetFile, original, "utf8");
  }

  const restoredSha256 = sha256Hex(await readFile(options.targetFile, "utf8"));
  if (restoredSha256 !== originalSha256) {
    throw new Error(`hash verification failed after restore: expected ${originalSha256}, got ${restoredSha256}`);
  }
  const executableCount = killed + unfalsifiableGuards.length;
  return {
    status: "completed",
    file: options.targetFile,
    originalSha256,
    restoredSha256,
    total: guards.length,
    killed,
    unfalsifiableGuards,
    compileErrors,
    timeouts,
    score: executableCount > 0 ? killed / executableCount : null,
  };
}

export interface OracleControlVerdict {
  validOracle: boolean;
  gold: TwoStageMutantOutcome;
  neutralStub: TwoStageMutantOutcome;
  wrongReturn: TwoStageMutantOutcome;
  reasons: string[];
}

/** Validates an oracle against Gold (must pass both stages), Neutral Stub (compile pass, assert fail), and Wrong Return (compile pass, assert fail). */
export async function verifyOracleControls(options: {
  runGold: () => Promise<TwoStageMutantOutcome>;
  runNeutralStub: () => Promise<TwoStageMutantOutcome>;
  runWrongReturn: () => Promise<TwoStageMutantOutcome>;
}): Promise<OracleControlVerdict> {
  const gold = await options.runGold();
  const neutralStub = await options.runNeutralStub();
  const wrongReturn = await options.runWrongReturn();
  const reasons: string[] = [];
  if (gold.classification !== "survived") reasons.push(`gold must pass both compile and assert stages (got ${gold.classification})`);
  if (neutralStub.classification !== "killed") reasons.push(`neutral stub must compile cleanly and fail assertions (got ${neutralStub.classification})`);
  if (wrongReturn.classification !== "killed") reasons.push(`wrong-return control must compile cleanly and fail assertions (got ${wrongReturn.classification})`);
  return { validOracle: reasons.length === 0, gold, neutralStub, wrongReturn, reasons };
}
