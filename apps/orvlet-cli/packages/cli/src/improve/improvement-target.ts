// The instruction file a reviewed improvement may change, and the append-only candidate change
// (specs/reviewed-agent-improvement.md, "Propose").
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";

const MAX_TARGET_BYTES = 1024 * 1024;

export interface ImprovementTarget {
  /** Project-relative path with `/` separators. */
  relativePath: string;
  absolutePath: string;
  kind: "agents" | "skill";
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

/** Classifies a project-relative path, or explains why it may not be changed. */
export function classifyImprovementTarget(relativePath: string): { kind: "agents" | "skill" } | { error: string } {
  const parts = relativePath.split("/");
  const name = parts.at(-1) ?? "";
  if (name === "AGENTS.md" || name === "AGENTS.override.md") return { kind: "agents" };
  if (name === "SKILL.md" && parts.length >= 4) {
    const skillsIndex = parts.length - 3;
    const parent = parts.slice(0, skillsIndex).join("/");
    if (parts[skillsIndex] === "skills" && (parent === ".orvlet" || parent === ".agents")) return { kind: "skill" };
  }
  return {
    error: `${relativePath} is not an instruction file an improvement may change. Allowed: AGENTS.md, AGENTS.override.md, or SKILL.md in .orvlet/skills/<name>/ or .agents/skills/<name>/. Settings, permissions, hooks, MCP and plugin files are never changed.`,
  };
}

/** Resolves and checks the target inside the project: a regular file, no link, no escape. */
export async function resolveImprovementTarget(projectRoot: string, requested: string): Promise<ImprovementTarget> {
  if (isAbsolute(requested) || requested.includes("\\")) {
    throw new Error("The target must be a project-relative path with '/' separators.");
  }
  const normalized = normalize(requested).split(sep).join("/");
  if (normalized.startsWith("../") || normalized === ".." || normalized !== requested.replace(/^\.\//u, "")) {
    throw new Error("The target must be a plain project-relative path without '.' or '..' segments.");
  }
  const classified = classifyImprovementTarget(normalized);
  if ("error" in classified) throw new Error(classified.error);
  const root = await realpath(projectRoot);
  const absolutePath = join(root, normalized);
  // Every component must be a real directory or file inside the project: no symbolic links.
  let current = root;
  for (const part of normalized.split("/")) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) throw new Error(`${normalized} does not exist.`);
    if (info.isSymbolicLink()) throw new Error(`${relative(root, current)} is a symbolic link; the target must be a regular file in the project.`);
  }
  const info = await lstat(absolutePath);
  if (!info.isFile()) throw new Error(`${normalized} is not a regular file.`);
  if (info.size > MAX_TARGET_BYTES) throw new Error(`${normalized} is larger than 1 MiB.`);
  if (!isInside(root, await realpath(absolutePath))) throw new Error(`${normalized} is outside the project.`);
  if (basename(normalized) === "AGENTS.md") {
    const override = join(dirname(absolutePath), "AGENTS.override.md");
    if (await lstat(override).catch(() => null)) {
      throw new Error(`${normalized} is shadowed by AGENTS.override.md in the same folder, so a change to it would have no effect. Target AGENTS.override.md instead.`);
    }
  }
  return { relativePath: normalized, absolutePath, kind: classified.kind };
}

/** The candidate bytes: the exact base bytes followed by one reviewed-correction section. */
export function buildCandidate(base: string, id: string, instruction: string): string {
  const separator = base.length === 0 ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${separator}## Reviewed correction ${id}\n\n${instruction.trim()}\n`;
}

function lines(text: string): { lines: string[]; finalNewline: boolean } {
  if (text.length === 0) return { lines: [], finalNewline: true };
  const finalNewline = text.endsWith("\n");
  const split = text.split("\n");
  if (finalNewline) split.pop();
  return { lines: split, finalNewline };
}

/** A unified diff of an append-only change (the candidate always starts with the base bytes). */
export function appendOnlyDiff(path: string, base: string, candidate: string): string {
  if (!candidate.startsWith(base)) throw new Error("The candidate change is not append-only.");
  const before = lines(base);
  const after = lines(candidate);
  const contextCount = Math.min(3, before.lines.length);
  const contextStart = before.lines.length - contextCount;
  const body: string[] = [];
  for (let index = contextStart; index < before.lines.length; index += 1) {
    const line = before.lines[index]!;
    const last = index === before.lines.length - 1;
    if (last && !before.finalNewline) {
      body.push(`-${line}`, "\\ No newline at end of file", `+${line}`);
    } else {
      body.push(` ${line}`);
    }
  }
  for (const line of after.lines.slice(before.lines.length)) body.push(`+${line}`);
  const oldStart = contextCount === 0 ? 0 : contextStart + 1;
  const newCount = after.lines.length - contextStart;
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldStart},${contextCount} +${contextStart + 1},${newCount} @@`,
    ...body,
    "",
  ].join("\n");
}

/** True when the candidate keeps every base byte, including any front matter, unchanged. */
export function isAppendOnly(base: string, candidate: string): boolean {
  return candidate.length > base.length && candidate.startsWith(base);
}
