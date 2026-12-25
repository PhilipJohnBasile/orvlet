// The threat model and findings ledger files and the read-only Git lookups of the security
// validation tools (specs/security-finding-validation.md, "Files"). Reads and writes go through the
// file-system port; Git through the hardened, sandboxed read-only path of security_scan.

import { isAbsolute, join, relative, sep } from "node:path";
import {
  GIT_COMMIT_ID_PATTERN,
  isFileSystemPortError,
  SECURITY_FINDINGS_DEFAULT_PATH,
  SECURITY_LEDGER_MAX_BYTES,
  SECURITY_THREAT_MODEL_DEFAULT_PATH,
  SECURITY_THREAT_MODEL_MAX_BYTES,
  SecurityFindingsLedgerSchema,
  SecurityThreatModelSchema,
  type SecurityFindingsLedger,
  type SecurityThreatModel,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { isInside, resolveRealPath, toolTrace } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";
import {
  ledgerHeadPath,
  loadSealKey,
  readLedgerHead,
  reconcileLedger,
  sealedWrite,
  securitySealKeyPath,
  writeLedgerHead,
  type LedgerBinding,
} from "./seal.js";

export interface WorkspaceJsonPath {
  absolute: string;
  shown: string;
}

function insideRelative(root: string, absolute: string): string | undefined {
  const inside = relative(root, absolute);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return inside;
}

/**
 * The path relative to the workspace root: lexically, or else after resolving symbolic links of
 * both (a working directory reported as `/var/...` for a `/private/var/...` workspace, as the Bash
 * working-directory policy does on macOS, still names a file inside the workspace).
 */
async function workspaceRelativePath(context: ToolExecutionContext, absolute: string): Promise<string | undefined> {
  const lexical = insideRelative(context.workspaceRoot, absolute);
  if (lexical) return lexical;
  const port = context.fileSystemPort;
  if (!port) return undefined;
  try {
    const [realRoot, realTarget] = await Promise.all([
      resolveRealPath(port, context.workspaceRoot, context.abortSignal),
      resolveRealPath(port, absolute, context.abortSignal),
    ]);
    return insideRelative(realRoot, realTarget);
  } catch {
    return undefined;
  }
}

/** A workspace file for the threat model, ledger or SARIF: inside the workspace, never a secret file. */
export async function resolveSecurityFilePath(
  context: ToolExecutionContext,
  inputPath: string | undefined,
  fallback: string,
  operation: "read" | "write",
): Promise<WorkspaceJsonPath | { error: string }> {
  const requested = inputPath?.trim() || fallback;
  if (!requested) return { error: "A file path is needed." };
  const resolved = resolveWorkspacePath({
    inputPath: requested,
    operation,
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const inside = await workspaceRelativePath(context, resolved);
  if (!inside) return { error: `${requested} must be a file inside the workspace.` };
  // Always addressed below the workspace root as the session names it.
  const absolute = join(context.workspaceRoot, inside);
  if (isSecretFilePath(absolute) || isSecretFilePath(resolved)) return { error: `${requested} may contain secrets and cannot be used here.` };
  return { absolute, shown: inside.split(sep).join("/") };
}

/** Refuses a write whose real path (after symbolic links) leaves the workspace. */
export async function assertWritableInsideWorkspace(context: ToolExecutionContext, path: WorkspaceJsonPath): Promise<string | undefined> {
  const port = context.fileSystemPort!;
  const realRoot = await resolveRealPath(port, context.workspaceRoot, context.abortSignal);
  const realTarget = await resolveRealPath(port, path.absolute, context.abortSignal);
  if (!isInside(realRoot, realTarget) || realTarget === realRoot) {
    return `${path.shown} resolves outside the workspace through a symbolic link; nothing was written.`;
  }
  return undefined;
}

type JsonRead = { status: "ok"; json: unknown } | { status: "missing" } | { status: "invalid"; message: string };

async function readJson(context: ToolExecutionContext, path: WorkspaceJsonPath, maxBytes: number): Promise<JsonRead> {
  let content: string;
  try {
    const read = await context.fileSystemPort!.readTextFile(
      { path: path.absolute, maxBytes, trace: toolTrace(context) },
      { signal: context.abortSignal },
    );
    if (read.truncated || read.sizeBytes > maxBytes) return { status: "invalid", message: `${path.shown} is larger than ${maxBytes} bytes.` };
    content = read.content;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return { status: "missing" };
    return { status: "invalid", message: `${path.shown} could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
  try {
    return { status: "ok", json: JSON.parse(content) };
  } catch {
    return { status: "invalid", message: `${path.shown} is not valid JSON.` };
  }
}

export type ThreatModelRead =
  | { ok: true; path: WorkspaceJsonPath; model: SecurityThreatModel; problems: [] }
  | { ok: false; path: WorkspaceJsonPath; problems: string[] };

function duplicates(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const id of ids) (seen.has(id) ? repeated : seen).add(id);
  return [...repeated];
}

function commandProblems(where: string, command: readonly string[]): string[] {
  const program = command[0] ?? "";
  if (isAbsolute(program)) return [`${where}: the program must be a name on PATH or a relative path, not ${program}.`];
  if (program.split(/[\\/]/u).includes("..")) return [`${where}: the program path must stay inside the copy.`];
  return [];
}

/** Checks the threat model's schema and cross-references; every problem names its JSON path. */
export function checkThreatModel(json: unknown): { model?: SecurityThreatModel; problems: string[] } {
  const parsed = SecurityThreatModelSchema.safeParse(json);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.slice(0, 50).map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`),
    };
  }
  const model = parsed.data;
  const problems: string[] = [];
  for (const [list, ids] of [
    ["assets", model.assets.map((asset) => asset.id)],
    ["entryPoints", model.entryPoints.map((entry) => entry.id)],
    ["trustBoundaries", (model.trustBoundaries ?? []).map((boundary) => boundary.id)],
    ["threats", model.threats.map((threat) => threat.id)],
  ] as const) {
    for (const id of duplicates(ids)) problems.push(`${list}: the id ${id} is used more than once.`);
  }
  const entryIds = new Set(model.entryPoints.map((entry) => entry.id));
  const assetIds = new Set(model.assets.map((asset) => asset.id));
  for (const [index, threat] of model.threats.entries()) {
    if (!entryIds.has(threat.entryPoint)) problems.push(`threats.${index}.entryPoint: no entry point has the id ${threat.entryPoint}.`);
    for (const asset of threat.assets ?? []) {
      if (!assetIds.has(asset)) problems.push(`threats.${index}.assets: no asset has the id ${asset}.`);
    }
    problems.push(...commandProblems(`threats.${index}.reproduction.command`, threat.reproduction.command));
    if (threat.regression) problems.push(...commandProblems(`threats.${index}.regression.command`, threat.regression.command));
  }
  for (const [index, entry] of model.entryPoints.entries()) {
    if (isAbsolute(entry.file) || entry.file.split(/[\\/]/u).includes("..")) {
      problems.push(`entryPoints.${index}.file: use a path relative to the workspace.`);
    }
  }
  return problems.length > 0 ? { problems } : { model, problems };
}

export async function readThreatModel(context: ToolExecutionContext, inputPath: string | undefined): Promise<ThreatModelRead | { error: string }> {
  const path = await resolveSecurityFilePath(context, inputPath, SECURITY_THREAT_MODEL_DEFAULT_PATH, "read");
  if ("error" in path) return path;
  const read = await readJson(context, path, SECURITY_THREAT_MODEL_MAX_BYTES);
  if (read.status === "missing") {
    return { ok: false, path, problems: [`${path.shown} does not exist. Write a threat model there (specs/security-finding-validation.md).`] };
  }
  if (read.status === "invalid") return { ok: false, path, problems: [read.message] };
  const checked = checkThreatModel(read.json);
  return checked.model ? { ok: true, path, model: checked.model, problems: [] } : { ok: false, path, problems: checked.problems };
}

export type LedgerRead =
  | {
      ok: true;
      path: WorkspaceJsonPath;
      ledger: SecurityFindingsLedger;
      existed: boolean;
      /** Findings treated as unverified candidates on this read, with the reason. */
      downgraded: string[];
      /** Differences from Orvlet's head record found on this read (rollback, removal, replacement). */
      integrity: string[];
      key: Buffer;
      binding: LedgerBinding;
      headPath: string;
      /** The write counter this read saw; the next write continues from it. */
      sequence: number;
    }
  | { ok: false; error: string };

/** The workspace identity a ledger is bound to: the session's identity, else the root's real path. */
export async function ledgerIdentity(context: ToolExecutionContext): Promise<string> {
  const identity = context.workspaceIdentity?.trim();
  if (identity) return identity;
  if (!context.fileSystemPort) return context.workspaceRoot;
  return resolveRealPath(context.fileSystemPort, context.workspaceRoot, context.abortSignal).catch(() => context.workspaceRoot);
}

/** Which of the revisions are commits in this repository (one read-only Git call, then one per revision if that fails). */
async function existingCommits(context: ToolExecutionContext, revisions: readonly string[]): Promise<Set<string> | { error: string }> {
  const wanted = [...new Set(revisions)].filter((revision) => GIT_COMMIT_ID_PATTERN.test(revision));
  if (wanted.length === 0) return new Set();
  const listed = await runReadOnlyGit(context, ["rev-list", "--no-walk", "--ignore-missing", ...wanted], { toolName: "security_ledger" });
  if (listed.ok) return new Set(listed.stdout.split("\n").map((line) => line.trim()).filter((line) => wanted.includes(line)));
  // A revision that names a tree or blob fails the whole call; check each on its own.
  const found = new Set<string>();
  for (const revision of wanted) {
    const one = await runReadOnlyGit(context, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], { toolName: "security_ledger", okExitCodes: (code) => code === 0 || code === 1 });
    if (!one.ok) return { error: `The ledger's revisions could not be checked against this repository (${one.message}); it was not changed.` };
    if (one.exitCode === 0 && one.stdout.trim() === revision) found.add(revision);
  }
  return found;
}

export async function readLedger(context: ToolExecutionContext, inputPath: string | undefined, operation: "read" | "write"): Promise<LedgerRead> {
  const path = await resolveSecurityFilePath(context, inputPath, SECURITY_FINDINGS_DEFAULT_PATH, operation);
  if ("error" in path) return { ok: false, error: path.error };
  const keyPath = securitySealKeyPath();
  const key = await loadSealKey(keyPath);
  if (!Buffer.isBuffer(key)) return { ok: false, error: key.error };
  const binding: LedgerBinding = { identity: await ledgerIdentity(context), ledger: path.shown };
  const headPath = ledgerHeadPath(binding, keyPath);
  const headRead = await readLedgerHead(headPath, key, binding);
  if ("error" in headRead) return { ok: false, error: headRead.error };
  const read = await readJson(context, path, SECURITY_LEDGER_MAX_BYTES);
  if (read.status === "invalid") return { ok: false, error: `${read.message} Fix or move it; it was not changed.` };
  let file: SecurityFindingsLedger | undefined;
  if (read.status === "ok") {
    const parsed = SecurityFindingsLedgerSchema.safeParse(read.json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { ok: false, error: `${path.shown} is not a version 1 findings ledger (${issue ? `${issue.path.join(".")}: ${issue.message}` : "invalid"}). It was not changed.` };
    }
    file = parsed.data;
  }
  if (!file && !headRead.head) {
    return { ok: true, path, ledger: { version: 1, findings: [] }, existed: false, downgraded: [], integrity: [], key, binding, headPath, sequence: 0 };
  }
  const revisions = [...(file?.findings ?? []), ...(headRead.head?.findings ?? [])].map((finding) => finding.revision);
  const commits = await existingCommits(context, revisions);
  if (!(commits instanceof Set)) return { ok: false, error: commits.error };
  // Every state is checked against its seal, its own records, its revision and Orvlet's head
  // record on every read (and so on export).
  const reconciled = reconcileLedger({ file, ...(headRead.head ? { head: headRead.head } : {}), key, binding, revisionExists: (revision) => commits.has(revision) });
  return {
    ok: true,
    path,
    ledger: reconciled.ledger,
    existed: true,
    downgraded: reconciled.downgraded,
    integrity: reconciled.integrity,
    key,
    binding,
    headPath,
    sequence: reconciled.sequence,
  };
}

/**
 * Writes the ledger with every finding sealed for this workspace and ledger. Orvlet's head record
 * is written first, so a failed file write leaves the file looking older, never newer.
 */
export async function writeLedger(
  context: ToolExecutionContext,
  read: Extract<LedgerRead, { ok: true }>,
  ledger: SecurityFindingsLedger,
): Promise<string | undefined> {
  const refused = await assertWritableInsideWorkspace(context, read.path);
  if (refused) return refused;
  if (context.abortSignal.aborted) return "The call was cancelled before anything was written.";
  const next = sealedWrite(ledger.findings, read.key, read.binding, read.sequence, new Date().toISOString());
  try {
    await writeLedgerHead(read.headPath, next.head, read.key);
  } catch (error) {
    return `Orvlet's record of ${read.path.shown} could not be written (${error instanceof Error ? error.message : String(error)}); nothing was written.`;
  }
  return writeJsonFile(context, read.path, next.ledger);
}

/** Notes for tool results about what this read found: differences from Orvlet's record first. */
export function ledgerNotes(read: { downgraded: readonly string[]; integrity: readonly string[] }): string[] {
  const integrity = read.integrity.length === 0
    ? []
    : [`Ledger integrity: ${read.integrity.slice(0, 20).join(" ")}${read.integrity.length > 20 ? ` And ${read.integrity.length - 20} more.` : ""}`];
  return [...integrity, ...downgradedNote(read.downgraded)];
}

/** A note for tool results about findings this read did not trust. */
export function downgradedNote(downgraded: readonly string[]): string[] {
  if (downgraded.length === 0) return [];
  return [
    `Treated as unverified candidates (their claimed state and records are kept under "unverified", never as evidence): ${downgraded.slice(0, 20).join("; ")}${downgraded.length > 20 ? `; and ${downgraded.length - 20} more` : ""}.`,
  ];
}

export async function writeJsonFile(context: ToolExecutionContext, path: WorkspaceJsonPath, value: unknown): Promise<string | undefined> {
  const refused = await assertWritableInsideWorkspace(context, path);
  if (refused) return refused;
  if (context.abortSignal.aborted) return "The call was cancelled before anything was written.";
  await context.fileSystemPort!.writeTextFile(
    { path: path.absolute, content: `${JSON.stringify(value, null, 2)}\n`, createParents: true, atomic: true, trace: toolTrace(context) },
    { signal: context.abortSignal },
  );
  return undefined;
}

// ---------------- Git lookups ----------------

export async function resolveCommit(context: ToolExecutionContext, toolName: string, revision: string): Promise<{ commit: string } | { error: string }> {
  const trimmed = revision.trim();
  if (trimmed.startsWith("-")) return { error: `${revision} is not a revision.` };
  const result = await runReadOnlyGit(context, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${trimmed}^{commit}`], { toolName });
  const commit = result.ok ? result.stdout.trim() : "";
  if (!GIT_COMMIT_ID_PATTERN.test(commit)) return { error: `${revision} is not a commit in this repository${result.ok ? "" : ` (${result.message})`}.` };
  return { commit };
}

/** The workspace's folder inside the repository ("" at the top level, otherwise ending in "/"). */
export async function repositoryPrefix(context: ToolExecutionContext, toolName: string): Promise<{ prefix: string } | { error: string }> {
  const result = await runReadOnlyGit(context, ["rev-parse", "--show-prefix"], { toolName });
  if (!result.ok) return { error: `The workspace is not a Git repository (${result.message}).` };
  return { prefix: result.stdout.trim() };
}

export async function workspaceRelative(context: ToolExecutionContext, file: string): Promise<string | undefined> {
  if (!file.trim()) return undefined;
  const absolute = resolveWorkspacePath({ inputPath: file, operation: "read", workingDirectory: context.workspaceRoot, workspaceRoot: context.workspaceRoot });
  const inside = await workspaceRelativePath(context, absolute);
  return inside?.split(sep).join("/");
}

/** The blob id and text of a workspace file at a commit, or why it cannot be read. */
export async function fileAtCommit(
  context: ToolExecutionContext,
  toolName: string,
  commit: string,
  file: string,
): Promise<{ blob: string; content: string } | { error: string }> {
  const blob = await runReadOnlyGit(context, ["rev-parse", "--verify", "--quiet", `${commit}:./${file}`], { toolName });
  const id = blob.ok ? blob.stdout.trim() : "";
  if (!GIT_COMMIT_ID_PATTERN.test(id)) return { error: `${file} does not exist at ${commit.slice(0, 12)}.` };
  const content = await runReadOnlyGit(context, ["cat-file", "blob", id], { toolName, maxBytes: 4 * 1024 * 1024 });
  if (!content.ok) return { error: `${file} at ${commit.slice(0, 12)} could not be read (${content.message}).` };
  return { blob: id, content: content.stdout };
}
