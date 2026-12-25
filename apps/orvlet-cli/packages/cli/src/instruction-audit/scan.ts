/** Filesystem adapter for a bounded, read-only project instruction audit. */
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { AUDIT_RULES, reviewInstructions, type AuditFinding } from "./rules.js";

export const AUDIT_LIMITS = { entries: 10_000, depth: 12, files: 200, fileBytes: 256 * 1024, totalBytes: 8 * 1024 * 1024, findings: 1000 };
const CONTAINERS = new Set([".agents", ".claude", ".orvlet"]);
const SECTIONS = new Set(["skills", "agents", "commands"]);
const EXCLUDED = new Set(["node_modules", "vendor", "dist", "build", "coverage", "target"]);
const NAMES = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
const privateName = (name: string) => /^(?:\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/iu.test(name);
const inside = (root: string, path: string) => { const rel = relative(root, path); return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`); };
/** Both the open descriptor and its final pathname must still describe the same file. */
export function sameAuditFileIdentity(opened: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }, finalPath: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; nlink: number; isFile(): boolean }): boolean {
  return finalPath.isFile() && finalPath.nlink === 1 && opened.dev === finalPath.dev && opened.ino === finalPath.ino && opened.size === finalPath.size && opened.mtimeMs === finalPath.mtimeMs && opened.ctimeMs === finalPath.ctimeMs;
}
export interface InstructionAuditReport {
  version: 1; complete: boolean; scope: string; rules: string[];
  files: Array<{ path: string; bytes: number; sha256: string }>;
  findings: AuditFinding[]; issues: Array<{ path: string; reason: string }>;
}

export async function scanInstructions(directory: string): Promise<InstructionAuditReport> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Audit root must be a directory.");
  const report: InstructionAuditReport = { version: 1, complete: true,
    scope: "Project instructions only. Heuristic review candidates; no quality or security guarantee.",
    rules: [...AUDIT_RULES.map((rule) => rule.id), "repeated-instruction"], files: [], findings: [], issues: [] };
  let entries = 0, candidates = 0, totalBytes = 0, stopped = false;
  const issue = (path: string, reason: string) => { report.complete = false; report.issues.push({ path, reason }); };
  async function readCandidate(path: string, display: string) {
    if (++candidates > AUDIT_LIMITS.files) { issue(display, "Candidate file limit reached"); stopped = true; return; }
    let handle;
    try {
      const before = await lstat(path);
      if (!before.isFile() || before.nlink !== 1) { issue(display, "Not a singly linked regular file"); return; }
      if (!inside(root, await realpath(path))) { issue(display, "Path escapes the selected root"); return; }
      if (before.size > AUDIT_LIMITS.fileBytes) { issue(display, "File byte limit exceeded"); return; }
      if (totalBytes + before.size > AUDIT_LIMITS.totalBytes) { issue(display, "Total byte limit reached"); stopped = true; return; }
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
        issue(display, "File identity changed before reading"); return;
      }
      if (opened.size !== before.size || opened.mtimeMs !== before.mtimeMs || totalBytes + opened.size > AUDIT_LIMITS.totalBytes) {
        issue(display, "File changed before reading or exceeded the total byte bound"); return;
      }
      const buffer = Buffer.alloc(AUDIT_LIMITS.fileBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
      }
      const after = await handle.stat();
      const finalPath = await lstat(path);
      if (length > AUDIT_LIMITS.fileBytes || length !== opened.size || after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || !sameAuditFileIdentity(opened, finalPath) || !inside(root, await realpath(path))) {
        issue(display, "File changed during reading or exceeded its bound"); return;
      }
      totalBytes += length;
      const bytes = buffer.subarray(0, length);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) { issue(display, "Binary text is not audited"); return; }
      report.files.push({ path: display, bytes: length, sha256: createHash("sha256").update(bytes).digest("hex") });
      const findings = reviewInstructions(display, text);
      const remaining = AUDIT_LIMITS.findings - report.findings.length;
      report.findings.push(...findings.slice(0, remaining));
      if (findings.length > remaining) { issue(display, "Finding limit reached"); stopped = true; }
    } catch { issue(display, "Cannot read stable regular UTF-8 instructions"); }
    finally { await handle?.close(); }
  }
  async function walk(path: string, depth: number, mode: "project" | "container" | "content") {
    if (stopped) return;
    const display = relative(root, path).split(sep).join("/") || ".";
    if (depth > AUDIT_LIMITS.depth) { issue(display, "Directory depth limit reached"); return; }
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || !inside(root, await realpath(path))) { issue(display, "Unsafe directory refused"); return; }
      const directory = await opendir(path);
      for await (const entry of directory) {
        if (stopped) break;
        if (++entries > AUDIT_LIMITS.entries) { issue(display, "Directory entry limit reached"); stopped = true; break; }
        const name = entry.name;
        if (privateName(name) || EXCLUDED.has(name)) continue;
        const target = join(path, name);
        const candidate = NAMES.has(name) || (mode === "content" && /\.md$/iu.test(name) && !name.startsWith("."));
        if (candidate && !entry.isDirectory()) { await readCandidate(target, relative(root, target).split(sep).join("/")); continue; }
        if (entry.isSymbolicLink()) { if (CONTAINERS.has(name) || mode !== "project") issue(relative(root, target), "Linked directory is excluded"); continue; }
        if (!entry.isDirectory()) continue;
        if (mode === "container") { if (SECTIONS.has(name)) await walk(target, depth + 1, "content"); }
        else if (CONTAINERS.has(name)) await walk(target, depth + 1, "container");
        else if (!name.startsWith(".")) await walk(target, depth + 1, mode);
      }
    } catch { issue(display, "Cannot inspect directory"); }
  }
  await walk(root, 0, "project");
  report.files.sort((a, b) => a.path.localeCompare(b.path));
  report.findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule));
  report.issues.sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason));
  return report;
}
