// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet doctor macos-floor` & `orvlet doctor msl-audit`
// (specs/council-r5-track2-cli-doctor-manifest-opera.md, #3361, #3399):
// Pure-CPU asynchronous read-only audits of native Swift Package.swift deployment floors /
// macOS 26/27 availability guards and Metal Shading Language (.metal) LibraryLoad safety.
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SECRET_REDACTION_MARKER, SECRET_TOKEN_SHAPES } from "@orvlet/shared/secret-text-redaction";
import { auditMacOSFloor } from "@orvlet/shared/wave-a/cua-shield-and-macos-floor";
import { auditMetalLibraryLoadSafety } from "@orvlet/shared/wave-a4/tensorfold-msl-guard-and-mlx-swift-sync";
import { extractCwdOption } from "./cwd-option.js";

const IGNORED_DIRS = new Set([".build", ".git", ".swiftpm", "node_modules", "target"]);
const STRICT_FLOORS = new Set([15, 26, 27] as const);

export const DOCTOR_MACOS_FLOOR_USAGE = `Usage:
  orvlet doctor macos-floor [--repo <dir>] [--strict-floor 15|26|27] [--symbol <api>]... [--json] [--cwd <dir>]

Read-only pure-CPU audit of Package.swift manifests and Swift availability scopes under packages/desktop/native/.
Exit codes: 0 scan succeeded (or strict floor not blocked), 1 strict floor blocked, 2 invalid arguments or missing repo.
`;

export const DOCTOR_MSL_AUDIT_USAGE = `Usage:
  orvlet doctor msl-audit [paths...] [--reservations <json>] [--json] [--cwd <dir>]

Read-only pure-CPU audit of .metal shader files for macOS 27 LibraryLoad duplicate threadgroup-size attributes
and >32 KiB threadgroup memory reservations (defaults to packages/desktop/native).
Exit codes: 0 clean, 1 shader safety findings, 2 invalid path or arguments.
`;

export interface DoctorNativeAuditContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
}

export interface PackageMacOSFloorEntry {
  readonly packageDir: string;
  readonly manifestPath: string;
  readonly swiftFileCount: number;
  readonly floor: string | null;
  readonly targets: ReturnType<typeof auditMacOSFloor>["targets"];
  readonly unguarded: ReturnType<typeof auditMacOSFloor>["unguarded"];
  readonly review: ReturnType<typeof auditMacOSFloor>["review"];
}

export interface MacOSFloorTargetSummary {
  readonly target: 15 | 26 | 27;
  readonly clearCount: number;
  readonly blockedCount: number;
  readonly reviewCount: number;
  readonly blockedPackages: readonly string[];
}

export interface MacOSFloorAuditReport {
  readonly schemaVersion: "doctor_macos_floor_v1";
  readonly status: "ok" | "blocked";
  readonly passed: boolean;
  readonly repoRoot: string;
  readonly packageCount: number;
  readonly totalSwiftFiles: number;
  readonly strictFloor: 15 | 26 | 27 | null;
  readonly strictBlocked: boolean;
  readonly unguardedCount: number;
  readonly reviewCount: number;
  readonly declaredFloors: Readonly<Record<string, string | null>>;
  readonly targetSummary: readonly MacOSFloorTargetSummary[];
  readonly packages: readonly PackageMacOSFloorEntry[];
}

export interface MslFileAuditEntry {
  readonly path: string;
  readonly safe: boolean;
  readonly kernels: readonly string[];
  readonly errors: readonly string[];
}

export interface MslAuditReport {
  readonly schemaVersion: "doctor_msl_audit_v1";
  readonly status: "clean" | "failed";
  readonly clean: boolean;
  readonly scannedFileCount: number;
  readonly entrypointCount: number;
  readonly errorCount: number;
  readonly files: readonly MslFileAuditEntry[];
  readonly findings: readonly { readonly path: string; readonly error: string }[];
}

function toPosixRel(root: string, target: string): string {
  const rel = relative(root, target).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") ? rel : target.replaceAll("\\", "/");
}

function scrubTokens(text: string): string {
  let out = text;
  for (const shape of SECRET_TOKEN_SHAPES) out = out.replace(shape, SECRET_REDACTION_MARKER);
  return out;
}

async function walkMatchingFiles(
  dir: string,
  matchFile: (name: string) => boolean,
  skipDir?: (fullPath: string) => boolean,
): Promise<string[]> {
  if (skipDir?.(dir)) return [];
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await walkMatchingFiles(full, matchFile, skipDir)));
    else if (entry.isFile() && matchFile(entry.name)) found.push(full);
  }
  return found.sort();
}

export async function collectMacOSFloorAudit(
  repoRoot: string,
  options: { readonly strictFloor?: 15 | 26 | 27; readonly symbols?: readonly string[] } = {},
): Promise<MacOSFloorAuditReport> {
  const nativeDir = join(repoRoot, "packages/desktop/native");
  const nativeStat = await stat(nativeDir).catch(() => null);
  if (!nativeStat?.isDirectory()) throw new Error(`Missing native Swift directory: ${nativeDir}`);

  const manifests = await walkMatchingFiles(nativeDir, (n) => n === "Package.swift");
  if (manifests.length === 0) throw new Error(`No Package.swift manifests found under ${nativeDir}`);

  const packageRoots = new Set(manifests.map((m) => dirname(m)));
  const packages: PackageMacOSFloorEntry[] = [];
  let totalSwiftFiles = 0;

  for (const manifestAbs of manifests) {
    const pkgRoot = dirname(manifestAbs);
    const swiftAbsFiles = await walkMatchingFiles(
      pkgRoot,
      (n) => n.endsWith(".swift") && n !== "Package.swift",
      (d) => d !== pkgRoot && packageRoots.has(d),
    );
    totalSwiftFiles += swiftAbsFiles.length;
    const [manifestText, ...swiftTexts] = await Promise.all([
      readFile(manifestAbs, "utf8"),
      ...swiftAbsFiles.map((f) => readFile(f, "utf8")),
    ]);
    const manifestSource = { path: toPosixRel(repoRoot, manifestAbs), text: manifestText };
    const sources = swiftAbsFiles.map((f, idx) => ({ path: toPosixRel(repoRoot, f), text: swiftTexts[idx]! }));
    const audited = options.symbols?.length
      ? auditMacOSFloor(manifestSource, sources, options.symbols)
      : auditMacOSFloor(manifestSource, sources);
    packages.push({
      packageDir: toPosixRel(repoRoot, pkgRoot),
      manifestPath: manifestSource.path,
      swiftFileCount: sources.length,
      floor: audited.floor ?? null,
      targets: audited.targets,
      unguarded: audited.unguarded,
      review: audited.review,
    });
  }

  packages.sort((a, b) => (a.manifestPath < b.manifestPath ? -1 : a.manifestPath > b.manifestPath ? 1 : 0));
  const declaredFloors = Object.fromEntries(packages.map((p) => [p.packageDir, p.floor]));
  const targetSummary: MacOSFloorTargetSummary[] = ([15, 26, 27] as const).map((target) => {
    const blockedPackages: string[] = [];
    let clearCount = 0;
    let reviewCount = 0;
    for (const pkg of packages) {
      const entry = pkg.targets.find((t) => t.target === target);
      if (entry?.status === "blocked") blockedPackages.push(pkg.packageDir);
      else if (entry?.status === "clear-for-scanned-inputs") clearCount += 1;
      else reviewCount += 1;
    }
    return { target, clearCount, blockedCount: blockedPackages.length, reviewCount, blockedPackages };
  });

  const strictFloor = options.strictFloor ?? null;
  const strictBlocked = Boolean(strictFloor !== null && targetSummary.find((t) => t.target === strictFloor)?.blockedCount);
  const unguardedCount = packages.reduce((sum, p) => sum + p.unguarded.length, 0);
  const reviewCount = packages.reduce((sum, p) => sum + p.review.length, 0);
  return {
    schemaVersion: "doctor_macos_floor_v1", status: strictBlocked ? "blocked" : "ok", passed: !strictBlocked,
    repoRoot, packageCount: packages.length, totalSwiftFiles, strictFloor, strictBlocked,
    unguardedCount, reviewCount, declaredFloors, targetSummary, packages,
  };
}

export function formatMacOSFloorText(report: MacOSFloorAuditReport): string {
  const lines = [
    `Orvlet Native macOS Floor Audit (${report.packageCount} packages, ${report.totalSwiftFiles} Swift files)`,
    `Status: ${report.status} | unguarded sites: ${report.unguardedCount} | review sites: ${report.reviewCount}`,
  ];
  if (report.strictFloor !== null) {
    lines.push(`Strict target macOS ${report.strictFloor}: ${report.strictBlocked ? "BLOCKED" : "PASS"}`);
  }
  for (const pkg of report.packages) {
    const summary = pkg.targets.map((t) => `${t.target}:${t.status}`).join(", ");
    lines.push(`- ${pkg.packageDir} (floor=${pkg.floor ?? "unknown"}, files=${pkg.swiftFileCount}) [${summary}]`);
    for (const u of pkg.unguarded) lines.push(`    unguarded ${u.symbol} at ${u.path}:${u.line}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseReservationsJson(raw: string): Record<number, number> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--reservations must be a JSON object mapping slot indices to positive byte sizes.");
  }
  const out: Record<number, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const idx = Number(k);
    if (!/^(?:0|[1-9]\d*)$/u.test(k) || !Number.isSafeInteger(idx) || typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
      throw new Error(`Invalid threadgroup reservation entry "${k}".`);
    }
    out[idx] = v;
  }
  return out;
}

export async function collectMslAudit(
  targetPaths: readonly string[],
  baseCwd: string,
  reservations: Readonly<Record<number, number>> = {},
): Promise<MslAuditReport> {
  const discovered = new Set<string>();
  for (const rawTarget of targetPaths) {
    const abs = resolve(baseCwd, rawTarget);
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`Shader path does not exist: ${rawTarget}`);
    if (info.isFile()) {
      if (!abs.endsWith(".metal")) throw new Error(`Expected a .metal shader file or directory: ${rawTarget}`);
      discovered.add(abs);
    } else if (info.isDirectory()) {
      for (const f of await walkMatchingFiles(abs, (n) => n.endsWith(".metal"))) discovered.add(f);
    } else {
      throw new Error(`Unsupported filesystem entry: ${rawTarget}`);
    }
  }

  const sortedPaths = [...discovered].sort();
  const sources = await Promise.all(sortedPaths.map((p) => readFile(p, "utf8")));
  const files: MslFileAuditEntry[] = [];
  const findings: { path: string; error: string }[] = [];
  let entrypointCount = 0;

  for (let i = 0; i < sortedPaths.length; i += 1) {
    const relPath = toPosixRel(baseCwd, sortedPaths[i]!);
    const audited = auditMetalLibraryLoadSafety(sources[i]!, reservations);
    entrypointCount += audited.kernels.length;
    files.push({ path: relPath, safe: audited.safe, kernels: audited.kernels, errors: audited.errors });
    if (!audited.safe) for (const err of audited.errors) findings.push({ path: relPath, error: err });
  }

  const clean = findings.length === 0;
  return {
    schemaVersion: "doctor_msl_audit_v1", status: clean ? "clean" : "failed", clean,
    scannedFileCount: files.length, entrypointCount, errorCount: findings.length, files, findings,
  };
}

export function formatMslAuditText(report: MslAuditReport): string {
  const lines = [
    `Orvlet Metal LibraryLoad Audit (${report.scannedFileCount} .metal files, ${report.entrypointCount} entrypoints)`,
    `Status: ${report.status} (${report.errorCount} findings)`,
    ...report.findings.map((f) => `- ${f.path}: ${f.error}`),
  ];
  return `${lines.join("\n")}\n`;
}

function writeUsageError(ctx: DoctorNativeAuditContext, schemaVersion: string, usage: string, rawMsg: string, wantsJson: boolean): number {
  const msg = scrubTokens(rawMsg);
  if (wantsJson) ctx.stdout.write(`${JSON.stringify({ schemaVersion, status: "usage_error", error: msg }, null, 2)}\n`);
  ctx.stderr.write(`${msg}\n\n${usage}`);
  return 2;
}

async function runMacOSFloorSubcommand(ctx: DoctorNativeAuditContext, subArgv: readonly string[]): Promise<number> {
  const wantsJson = subArgv.includes("--json");
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...subArgv],
      options: {
        repo: { type: "string" },
        "strict-floor": { type: "string" },
        symbol: { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    return writeUsageError(ctx, "doctor_macos_floor_v1", DOCTOR_MACOS_FLOOR_USAGE, error instanceof Error ? error.message : String(error), wantsJson);
  }
  if (parsed.values.help) {
    ctx.stdout.write(DOCTOR_MACOS_FLOOR_USAGE);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    return writeUsageError(ctx, "doctor_macos_floor_v1", DOCTOR_MACOS_FLOOR_USAGE, `Unexpected positional argument "${parsed.positionals[0]}".`, Boolean(parsed.values.json));
  }
  let strictFloor: 15 | 26 | 27 | undefined;
  if (typeof parsed.values["strict-floor"] === "string") {
    const num = Number(parsed.values["strict-floor"]);
    if (!STRICT_FLOORS.has(num as 15 | 26 | 27)) {
      return writeUsageError(ctx, "doctor_macos_floor_v1", DOCTOR_MACOS_FLOOR_USAGE, `--strict-floor must be 15, 26, or 27 (received "${parsed.values["strict-floor"]}").`, Boolean(parsed.values.json));
    }
    strictFloor = num as 15 | 26 | 27;
  }
  const repoRoot = resolve(ctx.cwd, typeof parsed.values.repo === "string" ? parsed.values.repo : ".");
  const symbols = Array.isArray(parsed.values.symbol) ? (parsed.values.symbol as string[]) : undefined;
  try {
    const report = await collectMacOSFloorAudit(repoRoot, {
      ...(strictFloor !== undefined ? { strictFloor } : {}),
      ...(symbols ? { symbols } : {}),
    });
    ctx.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatMacOSFloorText(report));
    return report.strictBlocked ? 1 : 0;
  } catch (error) {
    return writeUsageError(ctx, "doctor_macos_floor_v1", DOCTOR_MACOS_FLOOR_USAGE, error instanceof Error ? error.message : String(error), Boolean(parsed.values.json));
  }
}

async function runMslAuditSubcommand(ctx: DoctorNativeAuditContext, subArgv: readonly string[]): Promise<number> {
  const wantsJson = subArgv.includes("--json");
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...subArgv],
      options: { reservations: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    return writeUsageError(ctx, "doctor_msl_audit_v1", DOCTOR_MSL_AUDIT_USAGE, error instanceof Error ? error.message : String(error), wantsJson);
  }
  if (parsed.values.help) {
    ctx.stdout.write(DOCTOR_MSL_AUDIT_USAGE);
    return 0;
  }
  try {
    const reservations = typeof parsed.values.reservations === "string" ? parseReservationsJson(parsed.values.reservations) : {};
    const targets = parsed.positionals.length > 0 ? parsed.positionals : ["packages/desktop/native"];
    const report = await collectMslAudit(targets, ctx.cwd, reservations);
    ctx.stdout.write(parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : formatMslAuditText(report));
    return report.clean ? 0 : 1;
  } catch (error) {
    return writeUsageError(ctx, "doctor_msl_audit_v1", DOCTOR_MSL_AUDIT_USAGE, error instanceof Error ? error.message : String(error), Boolean(parsed.values.json));
  }
}

export async function runDoctorNativeAuditCommand(context: DoctorNativeAuditContext): Promise<number> {
  let located: { argv: string[]; cwd: string };
  try {
    located = extractCwdOption(context.argv, () => context.cwd);
  } catch (error) {
    return writeUsageError(context, "doctor_native_audit_v1", DOCTOR_MACOS_FLOOR_USAGE, error instanceof Error ? error.message : String(error), context.argv.includes("--json"));
  }
  const tokens = located.argv[0] === "doctor" ? located.argv.slice(1) : located.argv;
  const nextCtx: DoctorNativeAuditContext = { ...context, argv: tokens.slice(1), cwd: located.cwd };
  if (tokens[0] === "macos-floor") return runMacOSFloorSubcommand(nextCtx, tokens.slice(1));
  if (tokens[0] === "msl-audit") return runMslAuditSubcommand(nextCtx, tokens.slice(1));
  return writeUsageError(nextCtx, "doctor_native_audit_v1", `${DOCTOR_MACOS_FLOOR_USAGE}\n${DOCTOR_MSL_AUDIT_USAGE}`, `Unknown native doctor audit subcommand "${tokens[0] ?? ""}".`, tokens.includes("--json"));
}
