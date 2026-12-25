// Instruction and rule files for config inheritance (specs/config-inheritance.md): reading, `@`
// imports, frontmatter activation and the per-item text cap.

import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  INHERITED_ITEM_MAX_CHARS,
  isMatchAllGlob,
  splitGlobList,
  type DiscoveredInheritedItem,
  type InheritedActivation,
  type InheritedScope,
  type InheritedTool,
} from "@orvlet/shared/config-inheritance";
import { frontmatterString, isPathInside, readBoundedFile, splitFrontmatter } from "./discoveryFs.js";

const MAX_IMPORT_DEPTH = 3;
const TRUNCATION_MARKER = "\n[truncated]";
const IMPORT_LINE = /^[ \t]*@((?:~\/|\.{1,2}\/|\/)?[\w./~-]+\.[A-Za-z0-9]+)[ \t]*$/u;

/**
 * Files an `@` import never pastes into the prompt: environment files, keys and credential stores.
 * The line stays as written, so the agent sees the reference but not the contents.
 */
const SECRET_IMPORT_PATTERNS: readonly RegExp[] = [
  /(^|[/\\])\.(ssh|gnupg|aws|azure|kube|docker)([/\\]|$)/iu,
  /(^|[/\\])\.env(\.[\w.-]+)?$/iu,
  /(^|[/\\])\.(netrc|npmrc|pypirc|git-credentials|pgpass|my\.cnf)$/iu,
  /(^|[/\\])(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/iu,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx|asc|gpg)$/iu,
  /(^|[/\\])(credentials|secrets?)(\.[\w-]+)?$/iu,
  /(^|[/\\])\.orvlet[/\\]/iu,
];

function isSecretImport(target: string): boolean {
  return SECRET_IMPORT_PATTERNS.some((pattern) => pattern.test(target));
}

export interface TextDiscoveryContext {
  workspacePath: string;
  homeDirectory: string;
  /** Repository root, or the workspace folder when there is none. */
  projectBoundary: string;
  /** Absolute paths of the AGENTS.md files Orvlet loads itself. */
  nativeInstructionPaths: ReadonlySet<string>;
  diagnostics: string[];
}

export function displayPathFor(context: TextDiscoveryContext, scope: InheritedScope, path: string): string {
  if (scope === "user") {
    return isPathInside(context.homeDirectory, path)
      ? `~/${path.slice(resolve(context.homeDirectory).length + 1)}`.replace(/\\/gu, "/")
      : path;
  }
  const workspace = resolve(context.workspacePath);
  if (isPathInside(workspace, path)) return path.slice(workspace.length + 1).replace(/\\/gu, "/") || ".";
  // An ancestor of the workspace (up to the repository root).
  let prefix = "";
  let base = workspace;
  while (!isPathInside(base, path)) {
    const parent = dirname(base);
    if (parent === base) return path;
    base = parent;
    prefix += "../";
  }
  return `${prefix}${path.slice(base.length + 1)}`.replace(/\\/gu, "/");
}

export function itemId(
  tool: InheritedTool,
  scope: InheritedScope,
  kind: DiscoveredInheritedItem["kind"],
  displayPath: string,
  name?: string,
): string {
  return `${tool}:${scope}:${kind}:${displayPath}${name ? `#${name}` : ""}`;
}

export function capItemText(text: string): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= INHERITED_ITEM_MAX_CHARS) return { text: trimmed, truncated: false };
  return {
    text: `${trimmed.slice(0, INHERITED_ITEM_MAX_CHARS - TRUNCATION_MARKER.length).trimEnd()}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

/** Expands whole-line `@path` imports (Claude Code and Gemini CLI convention). */
async function expandImports(
  text: string,
  filePath: string,
  context: TextDiscoveryContext,
  allowedRoot: string,
  depth: number,
  visited: Set<string>,
): Promise<string> {
  if (depth >= MAX_IMPORT_DEPTH || !text.includes("@")) return text;
  const lines = text.split("\n");
  const output: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/u.test(line)) inFence = !inFence;
    const match = inFence ? null : IMPORT_LINE.exec(line);
    if (!match) {
      output.push(line);
      continue;
    }
    const reference = match[1]!;
    const target = reference.startsWith("~/")
      ? join(context.homeDirectory, reference.slice(2))
      : isAbsolute(reference)
        ? reference
        : resolve(dirname(filePath), reference);
    if (context.nativeInstructionPaths.has(resolve(target))) {
      output.push(`(${reference} is AGENTS.md, which Orvlet already loads.)`);
      continue;
    }
    if (!isPathInside(allowedRoot, target) || visited.has(resolve(target))) {
      output.push(line);
      continue;
    }
    // Checked as written and after following links, so a harmless-looking link to `.env` is refused.
    const realTarget = await realpath(target).catch(() => resolve(target));
    if (isSecretImport(resolve(target)) || isSecretImport(realTarget)) {
      context.diagnostics.push(`${filePath}: the import ${reference} names a secret file and was not expanded`);
      output.push(line);
      continue;
    }
    let imported;
    try {
      imported = await readBoundedFile(target, { containRoot: allowedRoot });
    } catch {
      imported = null;
    }
    if (!imported) {
      output.push(line);
      continue;
    }
    visited.add(resolve(target));
    output.push(
      (
        await expandImports(imported.text.replace(/\r\n?/gu, "\n"), target, context, allowedRoot, depth + 1, visited)
      ).trimEnd(),
    );
  }
  return output.join("\n");
}

export interface TextFileSpec {
  tool: InheritedTool;
  scope: InheritedScope;
  kind: "instructions" | "rule";
  path: string;
  /** Display name; defaults to the file name. */
  name?: string;
  /** Expand `@path` imports (Claude, Gemini). */
  imports?: boolean;
  /** Parse rule frontmatter with this dialect. */
  dialect?: "cursor" | "windsurf" | "copilot";
  /** Folder that scoped globs are relative to. */
  baseDirectory?: string;
}

/** Reads one instruction or rule file. Returns null when it does not exist or is empty. */
export async function discoverTextFile(
  spec: TextFileSpec,
  context: TextDiscoveryContext,
): Promise<DiscoveredInheritedItem | null> {
  const allowedRoot = spec.scope === "user" ? context.homeDirectory : context.projectBoundary;
  let file;
  try {
    file = await readBoundedFile(spec.path, { containRoot: allowedRoot });
  } catch (error) {
    context.diagnostics.push(
      `${displayPathFor(context, spec.scope, spec.path)} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
  if (!file) return null;
  let body = file.text.replace(/\r\n?/gu, "\n");
  let activation: InheritedActivation | undefined;
  let note: string | undefined;
  if (spec.dialect) {
    const frontmatter = splitFrontmatter(body);
    body = frontmatter.body;
    const resolved = resolveRuleActivation(spec.dialect, frontmatter.data);
    activation = resolved.activation;
    note = frontmatter.error ?? resolved.note;
  }
  if (spec.imports) {
    body = await expandImports(body, spec.path, context, allowedRoot, 0, new Set([resolve(spec.path)]));
  }
  const capped = capItemText(body);
  if (!capped.text && activation?.mode !== "onRequest") return null;
  const displayPath = displayPathFor(context, spec.scope, spec.path);
  const name = spec.name ?? displayPath.split("/").at(-1) ?? displayPath;
  return {
    id: itemId(spec.tool, spec.scope, spec.kind, displayPath),
    tool: spec.tool,
    scope: spec.scope,
    kind: spec.kind,
    name,
    path: spec.path,
    displayPath,
    sizeBytes: file.sizeBytes,
    observedRevision: file.sha256,
    truncated: file.truncated || capped.truncated,
    activation: activation ?? { mode: "always" },
    text: capped.text,
    ...(spec.baseDirectory ? { baseDirectory: spec.baseDirectory } : {}),
    ...(note ? { note } : {}),
  };
}

/** Frontmatter → activation, per tool (specs/config-inheritance.md, "Item kinds and activation"). */
export function resolveRuleActivation(
  dialect: NonNullable<TextFileSpec["dialect"]>,
  data: Record<string, unknown>,
): { activation: InheritedActivation; note?: string } {
  const description = frontmatterString(data, "description");
  if (dialect === "cursor") {
    if (data.alwaysApply === true) return { activation: { mode: "always" } };
    const globs = splitGlobList(data.globs);
    if (globs.some(isMatchAllGlob)) return { activation: { mode: "always" } };
    if (globs.length > 0) return { activation: { mode: "glob", globs: globs.slice(0, 32) } };
    if (description) return { activation: { mode: "onRequest", description: description.slice(0, 1024) } };
    return { activation: { mode: "manual" } };
  }
  if (dialect === "windsurf") {
    const trigger = frontmatterString(data, "trigger");
    const globs = splitGlobList(data.globs);
    if (!trigger || trigger === "always_on") return { activation: { mode: "always" } };
    if (trigger === "glob") {
      if (globs.some(isMatchAllGlob)) return { activation: { mode: "always" } };
      return globs.length > 0
        ? { activation: { mode: "glob", globs: globs.slice(0, 32) } }
        : { activation: { mode: "manual" }, note: "Glob rule without globs: never attached" };
    }
    if (trigger === "model_decision") {
      return {
        activation: { mode: "onRequest", description: (description ?? "Windsurf rule").slice(0, 1024) },
      };
    }
    return { activation: { mode: "manual" } };
  }
  const globs = splitGlobList(data.applyTo);
  if (globs.length === 0) {
    return { activation: { mode: "manual" }, note: "No applyTo in the frontmatter: never attached" };
  }
  if (globs.some(isMatchAllGlob)) return { activation: { mode: "always" } };
  return { activation: { mode: "glob", globs: globs.slice(0, 32) } };
}
