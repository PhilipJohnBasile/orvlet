// Orvlet's private state (specs/tool-approvals.md, "Orvlet's private state"): the headless server's
// keys and tokens, the credential store and the other secret records in Orvlet's data folder are
// never read or written by agent tools. Unlike the secret-file ask this is a hard deny: no mode, rule,
// hook, approval or Full access releases it, because those files grant more than any task may hold
// (an admin token of `orvlet serve`, provider keys, OAuth tokens). Shell commands are scanned on the
// raw command line (private-state-shell.ts) and anything that cannot be checked is refused.

import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseModule } from "meriyah";
import { inspectBrowserPrivatePathCell, NODE_REPL_JS_TOOL_NAME } from "../../permission/browser-site-cell.js";
import { isOrvletPrivateStatePath, isOrvletWriteProtectedPath, privateStateWriteRefusal } from "@orvlet/shared";
import type { PermissionDecisionResult } from "../../permission/service.js";
import { listPatchPathsLenient } from "../apply-patch/parse.js";
import { externalDirectoryExemptions } from "./external-directory-permission.js";
import { scanShellCommand } from "./private-state-shell.js";
import { orvletPrivateStateLocations, orvletStorageRoots } from "@orvlet/shared/command-sandbox-spawn";
import type { ToolExecutorDeps } from "./types.js";
import { dataFileToolPaths } from "./data-file-tool-paths.js";

export const PRIVATE_STATE_RULE_ID = "path.orvletPrivateState";
export const PRIVATE_STATE_REASON =
  "Orvlet's own credentials, keys and server tokens are never available to the agent.";

/** Most existing paths resolved (for symbolic links) per call; a call that names more is refused. */
export const MAX_PRIVATE_STATE_LINK_CHECKS = 1_000;
/** Paths resolved at once. */
const LINK_CHECK_BATCH = 64;
/** Marker returned when the link budget is exhausted (fail closed). */
export const TOO_MANY_PATHS_MARKER = "(too many paths to check)";
/** Marker returned when a path could not be resolved (an error other than "not found", or too deep). */
export const UNCHECKABLE_PATH_MARKER = "(a path could not be checked)";
/** Marker returned when the workspace folder now resolves somewhere else than at the start. */
export const WORKSPACE_MOVED_MARKER = "(the workspace folder was replaced)";
/** Missing path levels resolved at most; a deeper missing path is refused. */
const MAX_MISSING_LEVELS = 256;

type PrivateStateDeps = Pick<ToolExecutorDeps, "fileSystemPort" | "getWorkingDirectory" | "externalDirectoryExemptions"> &
  Partial<Pick<ToolExecutorDeps, "getWorkspaceRoot">>;

/**
 * The workspace folder's real path, pinned the first time this process sees the folder (when the
 * tool executor of the task is created, before any tool runs). A later call that finds it resolving
 * elsewhere (the folder was swapped for a link) is refused.
 */
const PINNED_WORKSPACE_ROOTS = new Map<string, Promise<string | null>>();

/** The pinned real path; `null` when the folder could not be resolved at the pin (writes are refused). */
export function pinWorkspaceRealRoot(deps: PrivateStateDeps): Promise<string | null | undefined> {
  const root = deps.getWorkspaceRoot?.();
  const port = deps.fileSystemPort;
  if (!root || !port || !isAbsolute(root)) return Promise.resolve(undefined);
  let pinned = PINNED_WORKSPACE_ROOTS.get(root);
  if (!pinned) {
    pinned = nearestRealPath(port, root).then((entry) => (entry.failed ? null : entry.real));
    PINNED_WORKSPACE_ROOTS.set(root, pinned);
  }
  return pinned;
}

const PATH_FIELDS: Record<string, readonly string[]> = {
  Read: ["file_path"],
  Edit: ["file_path"],
  Write: ["file_path"],
  MultiEdit: ["file_path"],
  HashlineEdit: ["file_path"],
  CreateDocument: ["file_path"],
  SpecCreate: ["file_path"],
  SpecEditFrontmatter: ["file_path"],
  NotebookEdit: ["notebook_path"],
  GenerateImage: ["path"],
  Grep: ["path"],
  Glob: ["path"],
  ast_grep: ["path"],
  ast_edit: ["path"],
  security_scan: ["path"],
  ResolveConflicts: ["path"],
  scam_review: ["file_path"],
};

function stringField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** File tools that change the file they name. */
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "HashlineEdit", "CreateDocument", "EditDocumentElements", "SpecCreate", "SpecEditFrontmatter", "NotebookEdit", "GenerateImage", "ApplyPatch", "ast_edit"]);
const MAX_MCP_STRINGS = 200;

/** Every string argument of an MCP call (nested values included); a `file://` URL becomes its path. */
function mcpStringArguments(input: unknown): string[] {
  const found: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (found.length >= MAX_MCP_STRINGS || depth > 8) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 4096) return;
      if (/^file:\/\//iu.test(trimmed)) {
        try {
          const decoded = decodeURIComponent(new URL(trimmed).pathname);
          found.push(/^\/[A-Za-z]:\//u.test(decoded) ? decoded.slice(1) : decoded);
        } catch {
          found.push(trimmed);
        }
      } else found.push(trimmed);
      return;
    }
    if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
    else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item, depth + 1);
  };
  visit(input, 0);
  return found;
}

/** A proven browser cell is code; only its actual string values can name filesystem paths. */
function browserCellStringArguments(input: unknown): string[] | undefined {
  const code = stringField(input, "code");
  if (!code) return undefined;
  try {
    // This private-path proof constrains the bootstrap module and reserved bindings,
    // not merely the names of browser calls. Arbitrary Node/filesystem programs are unknown.
    if (!inspectBrowserPrivatePathCell(code).ok) return undefined;
    const values: string[] = [];
    const visit = (node: unknown, depth: number): boolean => {
      if (!node || typeof node !== "object") return true;
      if (depth > 64) return false;
      if (Array.isArray(node)) return node.every((item) => visit(item, depth + 1));
      const entry = node as Record<string, unknown>;
      const template = entry.type === "TemplateElement" ? entry.value as { cooked?: unknown; raw?: unknown } : undefined;
      const value = entry.type === "Literal" ? entry.value : template?.cooked ?? template?.raw;
      if (typeof value === "string" && value.trim()) {
        // The existing analyzer has proven these to be browser URLs, not file URLs.
        if (!/^https?:\/\//iu.test(value)) {
          if (value.length > 4096 || values.length >= MAX_MCP_STRINGS) return false;
          values.push(value);
        }
      }
      return Object.values(entry).every((item) => visit(item, depth + 1));
    };
    if (!visit(parseModule(code, { next: true }), 0)) return undefined;
    const other = Object.fromEntries(Object.entries(input as Record<string, unknown>).filter(([key]) => key !== "code"));
    return [...mcpStringArguments(values), ...mcpStringArguments(other)];
  } catch {
    return undefined;
  }
}

function shellCommandOf(tool: string, input: unknown): string | undefined {
  if (tool === "Bash" || tool === "TerminalStart") return stringField(input, "command");
  if (tool === "TerminalWrite") return stringField(input, "input");
  return undefined;
}

/**
 * Private-state paths (or refused shell words) a call names. Literal paths are checked as written,
 * resolved, and after following symbolic links; at most 1,000 existing paths are resolved, and a call
 * that names more is refused. File tools that would change a write-protected setting (as written or
 * through a symbolic link) and MCP tools whose string arguments name a private path are refused too.
 */
export async function resolvePrivateStateTargets(
  deps: PrivateStateDeps,
  toolName: string,
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const roots = (deps.externalDirectoryExemptions ?? externalDirectoryExemptions(env)).readOnly;
  const workingDirectory = deps.getWorkingDirectory();
  const found = new Set<string>();
  let literal: string[] = [];
  let writes = false;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || undefined;
  const command = shellCommandOf(toolName, input);
  if (command !== undefined) {
    const scan = scanShellCommand(command, {
      home,
      cwd: workingDirectory,
      roots,
      env,
      privateFolders: home ? orvletPrivateStateLocations(env, home).folders : [],
    });
    for (const word of scan.denied) found.add(word);
    literal = scan.literalPaths;
  } else {
    const fields = PATH_FIELDS[toolName];
    const mcp = toolName.startsWith("mcp__") || toolName.startsWith("mcpapp__");
    const browserArguments = toolName === NODE_REPL_JS_TOOL_NAME ? browserCellStringArguments(input) : undefined;
    if (toolName === NODE_REPL_JS_TOOL_NAME && browserArguments === undefined) return [UNCHECKABLE_PATH_MARKER];
    const data = dataFileToolPaths(toolName, input);
    const written = data
      ? [...data.read, ...data.write]
      : fields
      ? fields.map((field) => stringField(input, field)).filter((value): value is string => Boolean(value))
      : toolName === "ApplyPatch"
        ? listPatchPathsLenient(stringField(input, "patch_text") ?? "")
        : mcp
          ? browserArguments ?? mcpStringArguments(input)
          : [];
    writes = WRITE_TOOLS.has(toolName) || (data?.write.length ?? 0) > 0;
    for (const path of written) {
      const absolute = isAbsolute(path) ? resolve(path) : resolve(workingDirectory, path);
      if (isOrvletPrivateStatePath(path, roots) || isOrvletPrivateStatePath(absolute, roots)) found.add(path);
      else if (writes && (isOrvletWriteProtectedPath(path, roots, home) || isOrvletWriteProtectedPath(absolute, roots, home))) found.add(path);
      // Only strings that look like paths of an MCP call are resolved for links.
      else if (!mcp || /[\\/]/u.test(path)) literal.push(absolute);
    }
  }
  if (found.size > 0 || !deps.fileSystemPort) return [...found];
  const port = deps.fileSystemPort;
  // The workspace folder must still be the folder it was when the task started.
  const workspaceRoot = deps.getWorkspaceRoot?.();
  let currentWorkspace: string | undefined;
  if (workspaceRoot && isAbsolute(workspaceRoot) && literal.length > 0) {
    const pinned = await pinWorkspaceRealRoot(deps);
    // A folder that could not be resolved when the task started gives no baseline: writes are refused.
    if (pinned === null && writes) return [UNCHECKABLE_PATH_MARKER];
    const now = await nearestRealPath(port, workspaceRoot);
    if (typeof pinned === "string" && (now.failed || now.real !== pinned)) return [WORKSPACE_MOVED_MARKER];
    if (typeof pinned === "string") currentWorkspace = pinned;
  }
  // Symbolic links: a path is resolved through its nearest existing folder (the file itself may not
  // exist yet: `root -> ~/.orvlet`, then `Write root/lsp.json`). Only paths that exist count against
  // the budget; they are resolved in parallel batches, and a call that names more than the budget is
  // refused (fail closed).
  const storageRoots = home ? orvletStorageRoots(env, home) : [];
  const resolvedStorage = await Promise.all(storageRoots.map((root) => nearestRealPath(port, root)));
  const resolvedRoots = await Promise.all(roots.map((root) => nearestRealPath(port, root)));
  if ([...resolvedStorage, ...resolvedRoots].some((entry) => entry.failed)) return [UNCHECKABLE_PATH_MARKER];
  const realStorageRoots = resolvedStorage.map((entry) => entry.real);
  const realRoots = [...new Set([...roots, ...resolvedRoots.map((entry) => entry.real), ...storageRoots, ...realStorageRoots])];
  let checked = 0;
  for (let start = 0; start < literal.length; start += LINK_CHECK_BATCH) {
    const batch = await Promise.all(
      literal.slice(start, start + LINK_CHECK_BATCH).map(async (absolute) => ({ absolute, ...(await nearestRealPath(port, absolute)) })),
    );
    for (const { absolute, real, exists, failed } of batch) {
      // Fail closed: a path that could not be resolved is not assumed harmless.
      if (failed) return [UNCHECKABLE_PATH_MARKER];
      if (exists) {
        checked += 1;
        if (checked > MAX_PRIVATE_STATE_LINK_CHECKS) return [TOO_MANY_PATHS_MARKER];
      }
      if (isOrvletPrivateStatePath(real, realRoots)) {
        if (real !== absolute) found.add(real);
        continue;
      }
      // Writes (specs/tool-approvals.md): write-protected settings, and a write that reaches Orvlet's
      // storage through a link, including from a task worktree swapped for a link.
      if (
        writes &&
        privateStateWriteRefusal(absolute, real, {
          storageRoots,
          realStorageRoots,
          roots: realRoots,
          ...(home ? { home } : {}),
          ...(currentWorkspace ? { currentWorkspace } : {}),
        })
      )
        found.add(real);
    }
  }
  return [...found];
}

/** Windows reports ENOENT rather than ENAMETOOLONG for path components over 255 characters; fail closed. */
export function hasOverlongWindowsPathSegment(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && path.split(/[\\/]/u).some((part) => part.length > 255);
}

/** The real path of `path`'s nearest existing ancestor with the rest appended (the file may not exist yet). */
async function nearestRealPath(
  port: NonNullable<PrivateStateDeps["fileSystemPort"]>,
  path: string,
): Promise<{ real: string; exists: boolean; failed?: true }> {
  if (hasOverlongWindowsPathSegment(path)) return { real: path, exists: false, failed: true };
  const missing: string[] = [];
  let current = path;
  for (let depth = 0; depth < MAX_MISSING_LEVELS; depth += 1) {
    try {
      const info = await port.stat({ path: current });
      return { real: join(info.realPath ?? current, ...[...missing].reverse()), exists: missing.length === 0 };
    } catch (error) {
      // Only "not found" walks up; any other error (permission denied, not a folder) fails closed.
      if ((error as { code?: unknown } | null)?.code !== "not_found") return { real: path, exists: false, failed: true };
      const parent = dirname(current);
      if (parent === current) return { real: path, exists: false, failed: true };
      missing.push(basename(current));
      current = parent;
    }
  }
  return { real: path, exists: false, failed: true };
}

/** A hard deny when the call names private state; any other decision is kept. */
export function applyPrivateStatePermission(
  decision: PermissionDecisionResult,
  targets: readonly string[],
): PermissionDecisionResult {
  if (targets.length === 0) return decision;
  const tooMany = targets.includes(TOO_MANY_PATHS_MARKER);
  return {
    ...decision,
    decision: "deny",
    allowed: false,
    escalated: false,
    reason: tooMany
      ? `This command names more than ${MAX_PRIVATE_STATE_LINK_CHECKS} existing paths, so Orvlet cannot check that none of them leads to its private credentials. Split it into smaller commands.`
      : targets.includes(WORKSPACE_MOVED_MARKER)
        ? "The workspace folder now resolves to a different place than when the task started (it was replaced by a link), so Orvlet refuses file tools here."
        : targets.includes(UNCHECKABLE_PATH_MARKER)
          ? "Orvlet could not resolve a path this call names, so it cannot check that the path does not lead to its private state."
          : PRIVATE_STATE_REASON,
    ruleId: PRIVATE_STATE_RULE_ID,
  };
}
