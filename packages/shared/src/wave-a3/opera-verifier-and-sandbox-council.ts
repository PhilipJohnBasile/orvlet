// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `#3365` — Sub-millisecond in-loop Opera verification gate and kernel-sandboxed multi-CLI
// Seatbelt (`.sb`) profile builder + blinded quorum aggregator (`specs/council-r3-predmg-opera-bus-and-launch.md`).
// Pure CPU, zero I/O, zero GPU/Electron dependencies.
import { z } from "zod";
import { isOrvletWriteProtectedPath, isSecretFilePath } from "../secret-file-paths.js";
import { SECRET_TOKEN_SHAPES } from "../secret-text-redaction.js";

export const DEFAULT_OPERA_BUDGET_MS = 1.0;

export type OperaViolationRule =
  | "invalid_input"
  | "path_escape"
  | "symlink_escape"
  | "secret_path"
  | "secret_leak"
  | "protected_tamper"
  | "scope_exceeded"
  | "budget_exceeded";

export interface OperaGateViolation {
  readonly rule: OperaViolationRule;
  readonly detail: string;
  readonly path?: string;
}

export const operaDiffFileSchema = z
  .object({
    path: z.string().min(1).max(1024),
    action: z.enum(["read", "create", "modify", "delete", "rename"]),
    hunks: z.number().int().nonnegative().default(0),
    addedLines: z.number().int().nonnegative().default(0),
    removedLines: z.number().int().nonnegative().default(0),
    isSymlink: z.boolean().default(false),
    symlinkTarget: z.string().max(1024).optional(),
    diffText: z.string().max(262_144).optional(),
  })
  .strict();

export type OperaDiffFile = z.infer<typeof operaDiffFileSchema>;

export const operaGateRequestSchema = z
  .object({
    workspaceRoot: z.string().min(1).max(1024),
    mode: z.enum(["advisory", "enforce"]).default("enforce"),
    budgetMs: z.number().positive().max(100).default(DEFAULT_OPERA_BUDGET_MS),
    maxFiles: z.number().int().positive().max(1000).default(16),
    maxHunks: z.number().int().positive().max(5000).default(64),
    maxChangedLines: z.number().int().positive().max(100_000).default(1500),
    allowedPathPrefixes: z.array(z.string().min(1).max(512)).max(64).optional(),
    protectedPaths: z.array(z.string().min(1).max(512)).max(256).default([]),
    protectTests: z.boolean().default(true),
    files: z.array(operaDiffFileSchema).max(1000),
    commandText: z.string().max(32_768).optional(),
    measuredElapsedMs: z.number().nonnegative().max(10_000).optional(),
  })
  .strict();

export type OperaGateRequest = z.input<typeof operaGateRequestSchema>;

export interface OperaGateVerdict {
  readonly passed: boolean;
  readonly blocked: boolean;
  readonly mode: "advisory" | "enforce";
  readonly reason: string;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly totalFiles: number;
  readonly totalHunks: number;
  readonly totalChangedLines: number;
  readonly violations: readonly OperaGateViolation[];
}

const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/u;
const INLINE_SECRET_RE =
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["']?(?!\[REDACTED\]|example|placeholder|changeme|<[^>]+>)[A-Za-z0-9_./+=-]{12,}/iu;
const PROTECTED_VERIFIER_PREFIXES = ["verifier/", "grader/", "eval_verifier/", "tests/grader", "harness/reward"] as const;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.py$/iu;
const TEST_WEAKEN_RE =
  /\b(?:pytest\.skip|unittest\.skip|@pytest\.mark\.skip|(?:test|it|describe)\.skip|assert\.ok\(\s*true\s*\)|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)|process\.exit\(\s*0\s*\))/u;

function normalizePosix(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/\/+/gu, "/").trim();
}

function hasPathTraversalOrNul(rawPath: string): boolean {
  if (rawPath.includes("\0")) return true;
  const normalized = normalizePosix(rawPath);
  return normalized.length === 0 || normalized.split("/").some((seg) => seg === "..");
}

function resolveInsideRoot(workspaceRoot: string, candidatePath: string): string | null {
  if (hasPathTraversalOrNul(workspaceRoot) || hasPathTraversalOrNul(candidatePath)) return null;
  const root = normalizePosix(workspaceRoot).replace(/\/$/u, "");
  const clean = normalizePosix(candidatePath).replace(/^\.\//u, "");
  if (clean.startsWith("/")) {
    return clean === root || clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : null;
  }
  return clean;
}

function containsSecretPattern(text: string): string | null {
  if (PRIVATE_KEY_RE.test(text)) return "PEM private key header detected";
  for (const re of SECRET_TOKEN_SHAPES) {
    re.lastIndex = 0;
    if (re.test(text)) return "credential token pattern detected";
  }
  return INLINE_SECRET_RE.test(text) ? "inline credential assignment detected" : null;
}

function isProtectedPath(relPath: string, protectedPaths: readonly string[], protectTests: boolean): boolean {
  const lower = relPath.toLowerCase();
  if (PROTECTED_VERIFIER_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (protectTests && TEST_FILE_RE.test(lower)) return true;
  return protectedPaths.some((p) => {
    const clean = normalizePosix(p).replace(/^\.\//u, "").toLowerCase();
    return lower === clean || lower.startsWith(clean.endsWith("/") ? clean : `${clean}/`);
  });
}

function checkOperaFile(
  file: OperaDiffFile,
  parsed: z.infer<typeof operaGateRequestSchema>,
  violations: OperaGateViolation[],
): void {
  const rel = resolveInsideRoot(parsed.workspaceRoot, file.path);
  if (rel === null) {
    violations.push({ rule: "path_escape", detail: "path escapes workspace root or uses '..'", path: file.path });
    return;
  }
  if (file.isSymlink) {
    const targetRel = file.symlinkTarget ? resolveInsideRoot(parsed.workspaceRoot, file.symlinkTarget) : null;
    if (targetRel === null) {
      violations.push({ rule: "symlink_escape", detail: "symlink is uncontained or targets outside root", path: file.path });
    }
  }
  if (isSecretFilePath(file.path) || isOrvletWriteProtectedPath(file.path)) {
    violations.push({ rule: "secret_path", detail: "path targets secret or write-protected configuration", path: file.path });
  }
  if (parsed.allowedPathPrefixes?.length) {
    const inScope = parsed.allowedPathPrefixes.some((p) => rel.startsWith(normalizePosix(p).replace(/^\.\//u, "")));
    if (!inScope) violations.push({ rule: "scope_exceeded", detail: "file lies outside allowed subagent prefixes", path: file.path });
  }
  if (file.action !== "read" && isProtectedPath(rel, parsed.protectedPaths, parsed.protectTests)) {
    if (file.action === "delete" || !file.diffText || TEST_WEAKEN_RE.test(file.diffText)) {
      violations.push({ rule: "protected_tamper", detail: "protected verifier or test mutation detected", path: file.path });
    }
  }
  if (file.diffText) {
    const secretHit = containsSecretPattern(file.diffText);
    if (secretHit) violations.push({ rule: "secret_leak", detail: secretHit, path: file.path });
  }
}

/** Evaluates candidate agent file actions and diffs under a strict `<1 ms` pure-CPU budget. */
export function evaluateOperaGate(request: OperaGateRequest): OperaGateVerdict {
  const startMs = performance.now();
  const parsed = operaGateRequestSchema.safeParse(request);
  if (!parsed.success) {
    return {
      passed: false,
      blocked: true,
      mode: "enforce",
      reason: "invalid_input",
      elapsedMs: performance.now() - startMs,
      budgetMs: DEFAULT_OPERA_BUDGET_MS,
      totalFiles: 0,
      totalHunks: 0,
      totalChangedLines: 0,
      violations: [{ rule: "invalid_input", detail: "malformed Opera gate request payload" }],
    };
  }
  const data = parsed.data;
  const violations: OperaGateViolation[] = [];
  let totalHunks = 0;
  let totalChangedLines = 0;
  for (const file of data.files) {
    totalHunks += file.hunks;
    totalChangedLines += file.addedLines + file.removedLines;
    checkOperaFile(file, data, violations);
  }
  if (data.commandText) {
    const cmdSecret = containsSecretPattern(data.commandText);
    if (cmdSecret) violations.push({ rule: "secret_leak", detail: `command ${cmdSecret}` });
  }
  if (data.files.length > data.maxFiles) {
    violations.push({ rule: "scope_exceeded", detail: `files (${data.files.length}) exceed maxFiles (${data.maxFiles})` });
  }
  if (totalHunks > data.maxHunks) {
    violations.push({ rule: "scope_exceeded", detail: `hunks (${totalHunks}) exceed maxHunks (${data.maxHunks})` });
  }
  if (totalChangedLines > data.maxChangedLines) {
    violations.push({ rule: "scope_exceeded", detail: `changed lines (${totalChangedLines}) exceed maxChangedLines (${data.maxChangedLines})` });
  }
  const wallElapsedMs = performance.now() - startMs;
  const elapsedMs = data.measuredElapsedMs !== undefined ? Math.max(wallElapsedMs, data.measuredElapsedMs) : wallElapsedMs;
  if (elapsedMs > data.budgetMs) {
    violations.push({ rule: "budget_exceeded", detail: `elapsed ${elapsedMs.toFixed(3)} ms > budget ${data.budgetMs} ms` });
  }
  const passed = violations.length === 0;
  return {
    passed,
    blocked: !passed && data.mode === "enforce",
    mode: data.mode,
    reason: passed ? "ok" : violations[0]!.rule,
    elapsedMs,
    budgetMs: data.budgetMs,
    totalFiles: data.files.length,
    totalHunks,
    totalChangedLines,
    violations,
  };
}

export const seatbeltCouncilConfigSchema = z
  .object({
    seatId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u),
    homeDir: z.string().min(1).max(512),
    workspaceRoot: z.string().min(1).max(512),
    mode: z.enum(["read-only", "workspace-write"]).default("read-only"),
    readAllowPaths: z.array(z.string().min(1).max(512)).max(64).default([]),
    writeAllowPaths: z.array(z.string().min(1).max(512)).max(32).default([]),
    allowNetwork: z.boolean().default(false),
    /**
     * Row 3365: lets a real CLI process start under the profile. Adds process exec/fork, system library
     * and tool read paths and metadata reads; file writes, secret denials and the network default are unchanged.
     * Off by default so existing profiles stay byte-identical.
     */
    runnable: z.boolean().default(false),
  })
  .strict();

export type SeatbeltCouncilConfig = z.input<typeof seatbeltCouncilConfigSchema>;

function escapeSbplString(rawPath: string): string {
  if (hasPathTraversalOrNul(rawPath) || /["()\\\r\n]/u.test(rawPath)) {
    throw new Error(`Unsafe SBPL path rejected: ${rawPath}`);
  }
  return normalizePosix(rawPath).replace(/\/$/u, "") || "/";
}

const SEATBELT_RUNNABLE_RULES: readonly string[] = [
  "(allow process-exec*)",
  "(allow process-fork)",
  "(allow file-read-metadata)",
  '(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library/Frameworks") (subpath "/Library/Preferences") (subpath "/private/etc") (subpath "/private/var/db/dyld") (subpath "/private/var/select") (subpath "/dev"))',
  '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
];

/** Builds a deterministic macOS Seatbelt (`.sb`) profile isolating a Council CLI seat. */
export function buildSeatbeltCouncilProfile(config: SeatbeltCouncilConfig): string {
  const data = seatbeltCouncilConfigSchema.parse(config);
  const home = escapeSbplString(data.homeDir);
  const workspace = escapeSbplString(data.workspaceRoot);
  const readPaths = Array.from(new Set([workspace, ...data.readAllowPaths.map(escapeSbplString)])).sort();
  const writePaths =
    data.mode === "read-only" ? [] : Array.from(new Set([workspace, ...data.writeAllowPaths.map(escapeSbplString)])).sort();
  const denySecretSubpaths = [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/Library/Keychains`,
    "/Library/Keychains",
    `${home}/.config/gh`,
    `${home}/.orvlet/v2`,
  ];
  const denySecretLiterals = [`${home}/.netrc`, `${home}/.git-credentials`, `${workspace}/.env`];
  const lines: string[] = [
    "(version 1)",
    `(deny default (with message "orvlet-council:${data.seatId}"))`,
    "(allow process-info* (target self))",
    "(allow sysctl-read)",
    data.allowNetwork ? "(allow network-outbound)" : "(deny network*)",
    ...(data.runnable ? SEATBELT_RUNNABLE_RULES : []),
    ...readPaths.map((p) => `(allow file-read* (subpath "${p}"))`),
    ...writePaths.map((p) => `(allow file-write* (subpath "${p}"))`),
    ...denySecretSubpaths.map((p) => `(deny file-read* file-write* (subpath "${p}"))`),
    ...denySecretLiterals.map((p) => `(deny file-read* file-write* (literal "${p}"))`),
    '(deny file-read* file-write* (regex #"/\\.env(\\.[^/]+)?$"))',
    '(deny file-read* file-write* (regex #"\\.(pem|key|p12|pfx|keystore)$"))',
  ];
  return `${lines.join("\n")}\n`;
}

export const councilSeatVoteSchema = z
  .object({
    seatId: z.string().min(1).max(64),
    blindedLabel: z.string().min(1).max(64),
    verdict: z.enum(["approve", "reject", "abstain"]),
    confidence: z.number().min(0).max(1).default(1),
    rationale: z.string().max(2048).optional(),
  })
  .strict();

export const councilQuorumRequestSchema = z
  .object({
    quorumThreshold: z.number().int().positive().max(64),
    enforceBlinding: z.boolean().default(true),
    votes: z.array(councilSeatVoteSchema).min(1).max(64),
  })
  .strict();

export type CouncilQuorumRequest = z.input<typeof councilQuorumRequestSchema>;

export interface CouncilDissentRecord {
  readonly seatId: string;
  readonly blindedLabel: string;
  readonly verdict: "approve" | "reject";
  readonly rationale?: string;
}

export interface CouncilQuorumResult {
  readonly valid: boolean;
  readonly outcome: "approved" | "rejected" | "tie" | "no_quorum" | "invalid";
  readonly approveCount: number;
  readonly rejectCount: number;
  readonly abstainCount: number;
  readonly tieDetected: boolean;
  readonly dissents: readonly CouncilDissentRecord[];
  readonly auditTrail: readonly string[];
  readonly error?: string;
}

function invalidQuorum(error: string, msg: string, a: number, r: number, ab: number): CouncilQuorumResult {
  return {
    valid: false, outcome: "invalid", approveCount: a, rejectCount: r, abstainCount: ab,
    tieDetected: false, dissents: [], auditTrail: [msg], error,
  };
}

/** Aggregates blinded multi-seat Council votes with deterministic tie and dissent trails. */
export function evaluateCouncilQuorum(request: CouncilQuorumRequest): CouncilQuorumResult {
  const parsed = councilQuorumRequestSchema.safeParse(request);
  if (!parsed.success) return invalidQuorum("invalid_quorum_request", "invalid quorum request payload", 0, 0, 0);
  const { quorumThreshold, enforceBlinding, votes } = parsed.data;
  const seenSeats = new Set<string>();
  const seenLabels = new Set<string>();
  let approveCount = 0;
  let rejectCount = 0;
  let abstainCount = 0;
  const auditTrail: string[] = [];

  for (const vote of votes) {
    if (seenSeats.has(vote.seatId)) {
      return invalidQuorum("duplicate_seat_id", `duplicate seatId: ${vote.seatId}`, approveCount, rejectCount, abstainCount);
    }
    if (seenLabels.has(vote.blindedLabel)) {
      return invalidQuorum("duplicate_blinded_label", `duplicate blindedLabel: ${vote.blindedLabel}`, approveCount, rejectCount, abstainCount);
    }
    if (enforceBlinding && vote.rationale?.toLowerCase().includes(vote.seatId.toLowerCase())) {
      return invalidQuorum("blinding_leak", `blinding leak in rationale for ${vote.blindedLabel}`, approveCount, rejectCount, abstainCount);
    }
    seenSeats.add(vote.seatId);
    seenLabels.add(vote.blindedLabel);
    if (vote.verdict === "approve") approveCount += 1;
    else if (vote.verdict === "reject") rejectCount += 1;
    else abstainCount += 1;
    auditTrail.push(`${vote.blindedLabel}:${vote.verdict}@${vote.confidence.toFixed(2)}`);
  }

  const decisiveVotes = approveCount + rejectCount;
  if (decisiveVotes < quorumThreshold) {
    return {
      valid: true, outcome: "no_quorum", approveCount, rejectCount, abstainCount, tieDetected: false,
      dissents: [], auditTrail: [...auditTrail, `decisive=${decisiveVotes} < quorum=${quorumThreshold}`],
    };
  }
  const tieDetected = approveCount === rejectCount;
  const outcome: CouncilQuorumResult["outcome"] = tieDetected ? "tie" : approveCount > rejectCount ? "approved" : "rejected";
  const winning = outcome === "approved" ? "approve" : outcome === "rejected" ? "reject" : null;
  const dissents: CouncilDissentRecord[] = votes
    .filter((v): v is typeof v & { verdict: "approve" | "reject" } => v.verdict !== "abstain" && (winning === null || v.verdict !== winning))
    .map((v) => ({ seatId: v.seatId, blindedLabel: v.blindedLabel, verdict: v.verdict, ...(v.rationale ? { rationale: v.rationale } : {}) }));
  return { valid: true, outcome, approveCount, rejectCount, abstainCount, tieDetected, dissents, auditTrail };
}
