// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet opera check` & `orvlet council sandbox-profile`
// (specs/council-r5-track2-cli-doctor-manifest-opera.md, #3365):
// Pure-CPU sub-millisecond Opera candidate diff/action verification gate with secret redaction,
// and deterministic read-only/network-deny/secret-deny macOS Seatbelt (.sb) council profile builder.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SECRET_REDACTION_MARKER, SECRET_TOKEN_SHAPES } from "@orvlet/shared/secret-text-redaction";
import {
  buildSeatbeltCouncilProfile,
  evaluateOperaGate,
  type OperaDiffFile,
  type OperaGateRequest,
  type OperaGateVerdict,
} from "@orvlet/shared/wave-a3/opera-verifier-and-sandbox-council";
import { extractCwdOption } from "./cwd-option.js";

export const OPERA_CHECK_USAGE = `Usage:
  orvlet opera check --diff-file <path> [--workspace <dir>] [--budget-ms <n>] [--json] [--cwd <dir>]

Evaluate a candidate unified diff or JSON OperaGateRequest spec through evaluateOperaGate with secret redaction.
Exit codes: 0 passed, 1 gate rejection (secret_leak, path_escape, protected_test_tamper, budget_exceeded), 2 invalid input.
`;

export const COUNCIL_SANDBOX_PROFILE_USAGE = `Usage:
  orvlet council sandbox-profile --workspace <dir> [--out <path>] [--allow-read <dir>]... [--seat-id <id>] [--runnable] [--json] [--cwd <dir>]

Generate a deterministic read-only, network-deny, secret-deny macOS Seatbelt (.sb) council profile.
--runnable also allows process exec/fork and system tool/library reads so a CLI can start under it (writes, secrets and network stay denied).
Exit codes: 0 generated, 2 invalid workspace or arguments.
`;

export interface OperaCouncilCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface OperaCheckReport extends OperaGateVerdict {
  readonly schemaVersion: "opera_gate_check_v1";
  readonly status: "passed" | "rejected";
  readonly gateCodes: readonly string[];
  readonly redactedSecretCount: number;
  readonly sanitizedPreview: string;
}

export interface CouncilSandboxProfileReport {
  readonly schemaVersion: "council_sandbox_profile_v1";
  readonly status: "ok";
  readonly seatId: string;
  readonly workspaceRoot: string;
  readonly readAllowPaths: readonly string[];
  readonly mode: "read-only";
  readonly allowNetwork: false;
  readonly outPath: string | null;
  readonly profileSha256: string;
  readonly profile: string;
}

export function redactOperaSecrets(raw: string): { text: string; count: number } {
  let count = 0;
  const bump = () => ((count += 1), SECRET_REDACTION_MARKER);
  let text = raw
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu, bump)
    .replace(/\bBearer\s+[^\s"'\\,;]+/giu, () => ((count += 1), `Bearer ${SECRET_REDACTION_MARKER}`))
    .replace(
      /\b(api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)(\s*[:=]\s*)(["']?)(?!\[REDACTED\]|example|placeholder|changeme|<[^>]+>)[A-Za-z0-9_./+=-]{8,}\3/giu,
      (_m, key: string, sep: string) => ((count += 1), `${key}${sep}${SECRET_REDACTION_MARKER}`),
    );
  for (const shape of SECRET_TOKEN_SHAPES) text = text.replace(shape, bump);
  return { text, count };
}

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim().split("\t")[0]!;
  return trimmed !== "/dev/null" && (trimmed.startsWith("a/") || trimmed.startsWith("b/")) ? trimmed.slice(2) : trimmed;
}

export function parseUnifiedDiffToOperaFiles(diffContent: string): OperaDiffFile[] {
  const files: { path: string; action: OperaDiffFile["action"]; hunks: number; addedLines: number; removedLines: number; diffLines: string[] }[] = [];
  let cur: (typeof files)[number] | null = null;
  let pendingMinus: string | null = null;
  const flush = () => {
    if (cur?.path) files.push(cur);
    cur = null;
    pendingMinus = null;
  };
  for (const line of diffContent.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      flush();
      const m = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line) ?? /^diff --git (\S+) (\S+)$/u.exec(line);
      cur = { path: m ? stripDiffPrefix(`b/${m[2]!}`) : "", action: "modify", hunks: 0, addedLines: 0, removedLines: 0, diffLines: [line] };
    } else if (line.startsWith("new file mode ")) {
      if (cur) cur.action = "create";
      cur?.diffLines.push(line);
    } else if (line.startsWith("deleted file mode ")) {
      if (cur) cur.action = "delete";
      cur?.diffLines.push(line);
    } else if (line.startsWith("rename to ")) {
      if (cur) { cur.action = "rename"; cur.path = line.slice("rename to ".length).trim(); }
      cur?.diffLines.push(line);
    } else if (line.startsWith("--- ")) {
      pendingMinus = stripDiffPrefix(line.slice(4));
      cur?.diffLines.push(line);
    } else if (line.startsWith("+++ ")) {
      const plusPath = stripDiffPrefix(line.slice(4));
      cur ??= { path: plusPath === "/dev/null" ? (pendingMinus ?? "") : plusPath, action: "modify", hunks: 0, addedLines: 0, removedLines: 0, diffLines: [] };
      if (pendingMinus === "/dev/null") cur.action = "create";
      else if (plusPath === "/dev/null") { cur.action = "delete"; if (pendingMinus) cur.path = pendingMinus; }
      else if (plusPath) cur.path = plusPath;
      cur.diffLines.push(line);
      pendingMinus = null;
    } else if (cur) {
      cur.diffLines.push(line);
      if (line.startsWith("@@")) cur.hunks += 1;
      else if (line.startsWith("+")) cur.addedLines += 1;
      else if (line.startsWith("-")) cur.removedLines += 1;
    }
  }
  flush();
  return files.map((f) => ({
    path: f.path, action: f.action, hunks: f.hunks, addedLines: f.addedLines, removedLines: f.removedLines,
    isSymlink: false, diffText: f.diffLines.join("\n").slice(0, 262_144),
  }));
}

function buildOperaRequest(rawText: string, workspaceDir: string, budgetMs: number | undefined): OperaGateRequest {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error("Diff/action spec file is empty.");
  if (trimmed.startsWith("{")) {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected JSON object for OperaGateRequest.");
    const rec = parsed as Record<string, unknown>;
    return {
      ...(rec as unknown as OperaGateRequest),
      workspaceRoot: typeof rec.workspaceRoot === "string" && rec.workspaceRoot.trim() ? rec.workspaceRoot : workspaceDir,
      ...(budgetMs !== undefined ? { budgetMs } : {}),
    };
  }
  const files = parseUnifiedDiffToOperaFiles(rawText);
  if (files.length === 0) throw new Error("Input file is neither a JSON OperaGateRequest nor a non-empty unified diff.");
  return { workspaceRoot: workspaceDir, ...(budgetMs !== undefined ? { budgetMs } : {}), files };
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function writeUsage(ctx: OperaCouncilCommandContext, schemaVersion: string, usage: string, rawMsg: string, wantsJson: boolean): number {
  const { text: msg } = redactOperaSecrets(rawMsg);
  if (wantsJson) ctx.stdout.write(`${JSON.stringify({ schemaVersion, status: "usage_error", error: msg }, null, 2)}\n`);
  ctx.stderr.write(`${msg}\n\n${usage}`);
  return 2;
}

export async function runOperaCommand(context: OperaCouncilCommandContext): Promise<number> {
  const wantsJson = context.argv.includes("--json");
  let located: { argv: string[]; cwd: string };
  try {
    located = extractCwdOption(context.argv, () => context.cwd);
  } catch (e) {
    return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, e instanceof Error ? e.message : String(e), wantsJson);
  }
  const tokens = located.argv[0] === "opera" ? located.argv.slice(1) : located.argv;
  if (tokens.length === 1 && (tokens[0] === "--help" || tokens[0] === "-h")) { context.stdout.write(OPERA_CHECK_USAGE); return 0; }
  if (tokens[0] !== "check") return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, `Unknown opera subcommand "${tokens[0] ?? ""}".`, wantsJson);

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: tokens.slice(1),
      options: { "diff-file": { type: "string" }, workspace: { type: "string" }, "budget-ms": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      strict: true, allowPositionals: true,
    });
  } catch (e) {
    return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, e instanceof Error ? e.message : String(e), wantsJson);
  }
  if (parsed.values.help) { context.stdout.write(OPERA_CHECK_USAGE); return 0; }
  if (parsed.positionals.length > 0 || typeof parsed.values["diff-file"] !== "string" || !parsed.values["diff-file"].trim()) {
    return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, parsed.positionals.length > 0 ? `Unexpected positional "${parsed.positionals[0]}".` : "Missing required --diff-file <path>.", Boolean(parsed.values.json));
  }
  let budgetMs: number | undefined;
  if (typeof parsed.values["budget-ms"] === "string") {
    budgetMs = Number(parsed.values["budget-ms"]);
    if (!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > 100) {
      return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, `--budget-ms must be in (0, 100] (received "${parsed.values["budget-ms"]}").`, Boolean(parsed.values.json));
    }
  }

  const workspaceDir = resolve(located.cwd, typeof parsed.values.workspace === "string" ? parsed.values.workspace : ".");
  let rawInput: string;
  let request: OperaGateRequest;
  try {
    rawInput = await readFile(resolve(located.cwd, parsed.values["diff-file"]), "utf8");
    request = buildOperaRequest(rawInput, workspaceDir, budgetMs);
  } catch (e) {
    return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, e instanceof Error ? e.message : String(e), Boolean(parsed.values.json));
  }

  const verdict = evaluateOperaGate(request);
  if (verdict.reason === "invalid_input") {
    return writeUsage(context, "opera_gate_check_v1", OPERA_CHECK_USAGE, verdict.violations[0]?.detail ?? "Invalid Opera gate request.", Boolean(parsed.values.json));
  }
  const scrubbedInput = redactOperaSecrets(rawInput);
  let redactions = scrubbedInput.count;
  const violations = verdict.violations.map((v) => {
    const d = redactOperaSecrets(v.detail);
    const p = v.path ? redactOperaSecrets(v.path) : null;
    redactions += d.count + (p?.count ?? 0);
    return { rule: v.rule, detail: d.text, ...(p ? { path: p.text } : {}) };
  });
  const gateCodes = Array.from(new Set(violations.flatMap((v) => (v.rule === "protected_tamper" ? ["protected_tamper", "protected_test_tamper"] : [v.rule]))));
  const sanitizedPreview = scrubbedInput.text.split(/\r?\n/u).find((l) => l.trim().length > 0)?.slice(0, 160) ?? "";
  const report: OperaCheckReport = {
    schemaVersion: "opera_gate_check_v1", status: verdict.passed ? "passed" : "rejected",
    ...verdict, violations, gateCodes, redactedSecretCount: redactions, sanitizedPreview,
  };
  if (parsed.values.json) context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const lines = [
      `Orvlet Opera Gate: ${report.status.toUpperCase()} (reason=${report.reason}, elapsed=${report.elapsedMs.toFixed(3)}ms/${report.budgetMs}ms)`,
      `Files: ${report.totalFiles} | Hunks: ${report.totalHunks} | Changed lines: ${report.totalChangedLines} | Redacted secrets: ${report.redactedSecretCount}`,
      ...report.violations.map((v) => `- [${v.rule === "protected_tamper" ? "protected_test_tamper" : v.rule}] ${v.path ? `${v.path}: ` : ""}${v.detail}`),
    ];
    context.stdout.write(`${lines.join("\n")}\n`);
  }
  return verdict.passed ? 0 : 1;
}

export async function runCouncilCommand(context: OperaCouncilCommandContext): Promise<number> {
  const wantsJson = context.argv.includes("--json");
  let located: { argv: string[]; cwd: string };
  try {
    located = extractCwdOption(context.argv, () => context.cwd);
  } catch (e) {
    return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, e instanceof Error ? e.message : String(e), wantsJson);
  }
  const tokens = located.argv[0] === "council" ? located.argv.slice(1) : located.argv;
  if (tokens.length === 1 && (tokens[0] === "--help" || tokens[0] === "-h")) { context.stdout.write(COUNCIL_SANDBOX_PROFILE_USAGE); return 0; }
  if (tokens[0] !== "sandbox-profile") return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, `Unknown council subcommand "${tokens[0] ?? ""}".`, wantsJson);

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: tokens.slice(1),
      options: { workspace: { type: "string" }, out: { type: "string" }, "allow-read": { type: "string", multiple: true }, "seat-id": { type: "string" }, runnable: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      strict: true, allowPositionals: true,
    });
  } catch (e) {
    return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, e instanceof Error ? e.message : String(e), wantsJson);
  }
  if (parsed.values.help) { context.stdout.write(COUNCIL_SANDBOX_PROFILE_USAGE); return 0; }
  const rawWs = typeof parsed.values.workspace === "string" ? parsed.values.workspace.trim() : "";
  if (parsed.positionals.length > 0 || !rawWs || rawWs.split(/[/\\]/u).includes("..") || /["()\\\r\n\0]/u.test(rawWs)) {
    return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, parsed.positionals.length > 0 ? `Unexpected positional "${parsed.positionals[0]}".` : "Missing or unsafe --workspace <dir>.", Boolean(parsed.values.json));
  }
  const workspaceRoot = resolve(located.cwd, rawWs);
  const wsStat = await stat(workspaceRoot).catch(() => null);
  if (!wsStat?.isDirectory()) return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, `Workspace directory does not exist: ${rawWs}`, Boolean(parsed.values.json));

  const rawReads = Array.isArray(parsed.values["allow-read"]) ? (parsed.values["allow-read"] as string[]) : [];
  if (rawReads.some((r) => !r.trim() || r.split(/[/\\]/u).includes("..") || /["()\\\r\n\0]/u.test(r))) {
    return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, "Unsafe --allow-read path.", Boolean(parsed.values.json));
  }
  const readAllowPaths = rawReads.map((r) => resolve(located.cwd, r));
  const seatId = typeof parsed.values["seat-id"] === "string" ? parsed.values["seat-id"] : "council-seat-1";
  const homeDir = resolve(context.env?.HOME?.trim() || homedir());

  let profile: string;
  let outPath: string | null = null;
  try {
    profile = buildSeatbeltCouncilProfile({ seatId, homeDir, workspaceRoot, mode: "read-only", readAllowPaths, allowNetwork: false, runnable: Boolean(parsed.values.runnable) });
    if (typeof parsed.values.out === "string" && parsed.values.out.trim()) {
      outPath = resolve(located.cwd, parsed.values.out);
      await writeFileAtomic(outPath, profile);
    }
  } catch (e) {
    return writeUsage(context, "council_sandbox_profile_v1", COUNCIL_SANDBOX_PROFILE_USAGE, e instanceof Error ? e.message : String(e), Boolean(parsed.values.json));
  }
  const profileSha256 = createHash("sha256").update(profile, "utf8").digest("hex");
  if (parsed.values.json) {
    const report: CouncilSandboxProfileReport = {
      schemaVersion: "council_sandbox_profile_v1", status: "ok", seatId, workspaceRoot, readAllowPaths,
      mode: "read-only", allowNetwork: false, outPath, profileSha256, profile,
    };
    context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else context.stdout.write(profile);
  return 0;
}
