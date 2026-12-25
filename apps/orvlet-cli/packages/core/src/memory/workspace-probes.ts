// Read-only probes that check a memory's claims about the workspace before it is saved
// (specs/agent-memory.md, "Workspace validation before saving"). Pure policy over a FileSystemPort:
// only stat and readTextFile are used, no project code runs, and every probe shares one deadline.

import { isAbsolute, join, relative, sep } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";

export type MemoryValidationStatus = "validated" | "contradicted" | "unverifiable";
export type MemoryProbeKind = "path" | "script" | "config";

export interface MemoryProbeFinding {
  kind: MemoryProbeKind;
  status: MemoryValidationStatus;
  claim: string;
  detail: string;
}

export interface MemoryValidationResult {
  status: MemoryValidationStatus;
  findings: MemoryProbeFinding[];
}

export const MEMORY_PROBE_TIMEOUT_MS = 2_000;
export const MEMORY_PROBE_MAX_CLAIMS = 20;
export const MEMORY_PROBE_MAX_FILE_BYTES = 256 * 1024;

const PATH_EXTENSIONS = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|py|rs|go|swift|kt|java|css|html|sh|lock|txt|ini|cfg)$/iu;
const CONFIG_EXTENSIONS = /\.(?:json|ya?ml|toml|ini|cfg)$/iu;
const NEGATION = /\b(?:no longer|not exist|doesn't exist|does not exist|removed|deleted|renamed|moved|missing|never|(?<!\b(?:is|are|be|being|gets?|got|can be|are being)\s)used to|was|were|old|legacy|deprecated|instead of)\b/iu;
const PACKAGE_MANAGER_BUILTINS: ReadonlySet<string> = new Set([
  "install", "i", "add", "remove", "rm", "update", "up", "upgrade", "init", "exec", "dlx", "x", "run", "publish", "pack", "link",
  "unlink", "list", "ls", "outdated", "audit", "config", "cache", "store", "prune", "dedupe", "why", "create", "help", "version",
  "link", "patch", "env", "fetch", "rebuild", "import", "ci", "workspaces", "workspace", "info", "set", "get",
]);
const SCRIPT_PATTERN = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z][\w:.-]*)/giu;
const CONFIG_CLAIM_PATTERN = /`([\w.@/-]+)`\s*(?:is set to|is|=|:|set to|equals|to)\s*`([^`\n]{1,80})`/giu;

/** Claims about the workspace in a memory's text, checked against the workspace folder. */
export async function validateMemoryAgainstWorkspace(input: {
  fileSystem: FileSystemPort;
  workspaceRoot: string;
  texts: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<MemoryValidationResult> {
  const deadline = AbortSignal.timeout(input.timeoutMs ?? MEMORY_PROBE_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const ctx = { fs: input.fileSystem, root: input.workspaceRoot, signal };
  const findings: MemoryProbeFinding[] = [];
  for (const sentence of sentencesOf(input.texts.join("\n"))) {
    if (findings.length >= MEMORY_PROBE_MAX_CLAIMS) break;
    findings.push(...(await probeSentence(ctx, sentence)).slice(0, MEMORY_PROBE_MAX_CLAIMS - findings.length));
  }
  const status: MemoryValidationStatus = findings.some((f) => f.status === "contradicted")
    ? "contradicted"
    : findings.some((f) => f.status === "validated")
      ? "validated"
      : "unverifiable";
  return { status, findings };
}

/** One line per contradicted claim, for the writer to read. */
export function describeContradictions(result: MemoryValidationResult): string {
  return result.findings
    .filter((f) => f.status === "contradicted")
    .map((f) => `- ${f.claim}: ${f.detail}`)
    .join("\n");
}

interface ProbeContext {
  fs: FileSystemPort;
  root: string;
  signal: AbortSignal;
}

function sentencesOf(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+/u).map((s) => s.trim()).filter(Boolean);
}

async function probeSentence(ctx: ProbeContext, sentence: string): Promise<MemoryProbeFinding[]> {
  const negated = NEGATION.test(sentence);
  const findings: MemoryProbeFinding[] = [];
  const configTokens = new Set<string>();
  for (const match of sentence.matchAll(CONFIG_CLAIM_PATTERN)) {
    const file = pathTokensOf(sentence).find((token) => CONFIG_EXTENSIONS.test(token));
    if (!file || match[1] === file || !match[1] || match[2] === undefined) continue;
    configTokens.add(match[1]);
    configTokens.add(file);
    findings.push(negated ? unverifiable("config", `${file} ${match[1]}`, "negated or historical wording") : await probeConfig(ctx, file, match[1], match[2]));
  }
  for (const token of pathTokensOf(sentence)) {
    if (configTokens.has(token)) continue;
    findings.push(negated ? unverifiable("path", token, "negated or historical wording") : await probePath(ctx, token));
  }
  for (const match of sentence.matchAll(SCRIPT_PATTERN)) {
    const name = match[1];
    if (!name) continue;
    const viaRun = /\brun\s/iu.test(match[0]);
    if (!viaRun && PACKAGE_MANAGER_BUILTINS.has(name)) continue;
    findings.push(negated ? unverifiable("script", name, "negated or historical wording") : await probeScript(ctx, name));
  }
  return findings;
}

function pathTokensOf(sentence: string): string[] {
  const tokens: string[] = [];
  for (const match of sentence.matchAll(/`([^`\s]{1,200})`/gu)) {
    const token = match[1]!;
    if (/^[a-z]+:\/\//iu.test(token) || token.includes("*") || token.includes("$")) continue;
    if (token.includes("/") || PATH_EXTENSIONS.test(token)) tokens.push(token);
  }
  return tokens;
}

function unverifiable(kind: MemoryProbeKind, claim: string, detail: string): MemoryProbeFinding {
  return { kind, status: "unverifiable", claim, detail };
}

/** A workspace-relative path, or undefined when it would leave the workspace. */
function contained(root: string, token: string): string | undefined {
  const cleaned = token.replace(/^\.\//u, "").replace(/[:#]\d+(?::\d+)?$/u, "");
  const full = isAbsolute(cleaned) ? cleaned : join(root, cleaned);
  const rel = relative(root, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return full;
}

async function exists(ctx: ProbeContext, path: string): Promise<boolean | undefined> {
  try {
    await ctx.fs.stat({ path }, { signal: ctx.signal });
    return true;
  } catch (error) {
    if (ctx.signal.aborted) return undefined;
    return (error as { code?: string }).code === "not_found" ? false : undefined;
  }
}

async function probePath(ctx: ProbeContext, token: string): Promise<MemoryProbeFinding> {
  const full = contained(ctx.root, token);
  if (!full) return unverifiable("path", token, "outside the workspace");
  const found = await exists(ctx, full);
  if (found === undefined) return unverifiable("path", token, "could not be checked");
  return found
    ? { kind: "path", status: "validated", claim: token, detail: "exists in the workspace" }
    : { kind: "path", status: "contradicted", claim: token, detail: "does not exist in the workspace" };
}

async function readJsonOrText(ctx: ProbeContext, path: string): Promise<string | undefined> {
  try {
    const result = await ctx.fs.readTextFile({ path, maxBytes: MEMORY_PROBE_MAX_FILE_BYTES }, { signal: ctx.signal });
    return result.truncated ? undefined : result.content;
  } catch {
    return undefined;
  }
}

async function probeScript(ctx: ProbeContext, name: string): Promise<MemoryProbeFinding> {
  const text = await readJsonOrText(ctx, join(ctx.root, "package.json"));
  if (text === undefined) return unverifiable("script", name, "no readable package.json");
  try {
    const scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts;
    if (!scripts || typeof scripts !== "object") return unverifiable("script", name, "package.json has no scripts");
    return Object.hasOwn(scripts, name)
      ? { kind: "script", status: "validated", claim: name, detail: "is a package.json script" }
      : { kind: "script", status: "contradicted", claim: name, detail: "is not a package.json script" };
  } catch {
    return unverifiable("script", name, "package.json is not valid JSON");
  }
}

function lookup(value: unknown, key: string): { found: boolean; value?: unknown } {
  let current: unknown = value;
  for (const part of key.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return { found: false };
    current = (current as Record<string, unknown>)[part];
  }
  return { found: true, value: current };
}

function findUnique(value: unknown, key: string, depth = 0): unknown[] {
  if (value === null || typeof value !== "object" || depth > 8) return [];
  const own = Object.hasOwn(value, key) ? [(value as Record<string, unknown>)[key]] : [];
  return [...own, ...Object.values(value).flatMap((child) => findUnique(child, key, depth + 1))];
}

function sameValue(actual: unknown, claimed: string): boolean {
  const text = typeof actual === "string" ? actual : JSON.stringify(actual);
  return text === claimed.replace(/^["']|["']$/gu, "");
}

async function probeConfig(ctx: ProbeContext, file: string, key: string, claimed: string): Promise<MemoryProbeFinding> {
  const claim = `${file} ${key} = ${claimed}`;
  const full = contained(ctx.root, file);
  if (!full) return unverifiable("config", claim, "outside the workspace");
  const text = await readJsonOrText(ctx, full);
  if (text === undefined) return unverifiable("config", claim, "file is missing, too large or unreadable");
  let actual: { found: boolean; value?: unknown } | undefined;
  if (/\.json$/iu.test(file)) {
    try {
      const parsed: unknown = JSON.parse(text);
      actual = lookup(parsed, key);
      if (!actual.found) {
        const hits = findUnique(parsed, key);
        if (hits.length === 1) actual = { found: true, value: hits[0] };
      }
    } catch {
      return unverifiable("config", claim, "not strict JSON");
    }
  } else {
    const last = key.split(".").at(-1)!.replace(/[^\w-]/gu, "");
    const line = text.split("\n").find((l) => new RegExp(`^\\s*"?${last}"?\\s*[:=]`, "u").test(l));
    const raw = line?.split(/[:=]/u).slice(1).join("=").replace(/\s+#.*$/u, "").trim();
    actual = raw === undefined ? { found: false } : { found: true, value: raw.replace(/^["']|["']$/gu, "") };
  }
  if (!actual.found) return unverifiable("config", claim, "key not found in the file");
  return sameValue(actual.value, claimed)
    ? { kind: "config", status: "validated", claim, detail: "matches the file" }
    : { kind: "config", status: "contradicted", claim, detail: `the file has ${JSON.stringify(actual.value)}` };
}
