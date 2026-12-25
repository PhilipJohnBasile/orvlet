import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
  traceContextToLogContext,
  type PermissionRuleset,
  type TraceContext,
} from "@orvlet/contracts";
import type { ReadFileStateEntry } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { formatProjectMemoryIndexContent } from "../../memory/index-content.js";
import {
  denyReadRefusal,
  resolveApprovalControls,
} from "../../tool/executor/approval-controls.js";
import {
  resolveExternalDirectoryTargets,
  uncoveredExternalDirectories,
} from "../../tool/executor/external-directory-permission.js";
import { resolveFileLinkRefusal } from "../../tool/executor/file-link-guard.js";
import { resolveCaseInsensitivePaths } from "../../tool/executor/path-case-permission.js";
import { resolveRuntimePermissionCapability } from "../../tool/executor/permission-capability.js";
import { resolvePrivateStateTargets } from "../../tool/executor/private-state-permission.js";
import {
  resolveSecretReadTargets,
  uncoveredSecretPaths,
} from "../../tool/executor/secret-file-permission.js";
import {
  readFileForCompactRestore,
  type PostCompactFileRead,
} from "../../tool/handlers/read-compact-restore.js";
import { normalizeReadFileStateMtimeMs } from "../../tool/read-file-state.js";

const READ_TOOL_NAME = "Read";
const MEMORY_INDEX_FILE_NAME = "MEMORY.md";
const SKIPPED_FILE_READ: PostCompactFileRead = { type: "skipped" };

/**
 * Re-reads post-compact candidate files fresh from disk after evaluating symlink-escape,
 * project Read deny, sandbox denyRead, private-state, secret-file, and outside-read guards
 * against BOTH canonical `realpath` and raw `requestedPath`.
 */
export async function readPostCompactFiles(
  runtime: AgentRuntimeInternal,
  filePaths: readonly string[],
  requestedPaths: readonly (string | undefined)[],
  input: { abortSignal?: AbortSignal; contextWindow?: number; traceContext: TraceContext },
): Promise<PostCompactFileRead[]> {
  const fileSystemPort = runtime.fileSystemPort;
  if (!fileSystemPort) return filePaths.map(() => SKIPPED_FILE_READ);

  const readEntry = runtime.registry.get(READ_TOOL_NAME);
  if (!readEntry) return filePaths.map(() => SKIPPED_FILE_READ);

  const guardDeps = {
    executionPort: runtime.executionPort,
    fileSystemPort,
    getMemoryRoot: () => runtime.memoryRoot,
    getWorkingDirectory: () => runtime.workingDirectory,
    getWorkspaceRoot: () => runtime.workspaceRoot,
    registry: runtime.registry,
    workspaceIdentity: runtime.config.workspaceIdentity?.toString(),
  };

  let projectRules: PermissionRuleset | null;
  let approvalControls: Awaited<ReturnType<typeof resolveApprovalControls>>;
  let caseInsensitivePaths = false;
  try {
    projectRules = await loadRuntimeProjectPermissionRules(runtime);
    approvalControls = await resolveApprovalControls(guardDeps);
    caseInsensitivePaths = await resolveCaseInsensitivePaths(guardDeps, READ_TOOL_NAME, projectRules);
  } catch (error) {
    if (input.abortSignal?.aborted) throw error;
    logSkippedFileRestore(runtime, input.traceContext, error);
    return filePaths.map(() => SKIPPED_FILE_READ);
  }

  const mode = runtime.getMode();
  const planEnabled = runtime.getPlanEnabled?.();
  const runtimeScope =
    runtime.config.taskType === "subagent_child" ? ("subagent" as const) : ("main" as const);

  return Promise.all(
    filePaths.map(async (filePath, index) => {
      const requestedPath = requestedPaths[index];
      try {
        const deniedReason = await evaluatePostCompactReadDenyReason({
          approvalControls,
          caseInsensitivePaths,
          filePath,
          guardDeps,
          mode,
          planEnabled,
          projectRules,
          readEntry,
          requestedPath,
          runtime,
          runtimeScope,
        });
        if (deniedReason) {
          runtime.logger?.info("Post-compact file restore skipped a denied or unsafe file", {
            ...traceContextToLogContext(input.traceContext),
            event: "compact.file_restore.denied",
            filePath,
            module: "core.runtime",
            reason: deniedReason,
            status: "completed",
          });
          return SKIPPED_FILE_READ;
        }
        return await readFileForCompactRestore({
          abortSignal: input.abortSignal,
          contextWindow: input.contextWindow,
          filePath,
          fileSystemPort,
          requestedPath,
          trace: input.traceContext,
          workingDirectory: runtime.workingDirectory,
          workspaceRoot: runtime.workspaceRoot,
        });
      } catch (error) {
        if (input.abortSignal?.aborted) throw error;
        logSkippedFileRestore(runtime, input.traceContext, error, filePath);
        return SKIPPED_FILE_READ;
      }
    }),
  );
}

/**
 * Re-reads `MEMORY.md` fresh from disk (refusing leaf symlinks/FIFOs via `O_NOFOLLOW`) so live
 * `ReadFileState` stays current after compaction without injecting stale cached text.
 */
export async function readFreshMemoryIndexReadFileStateEntry(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    traceContext: TraceContext;
  },
): Promise<ReadFileStateEntry | undefined> {
  const fileSystemPort = runtime.fileSystemPort;
  const memoryRoot = runtime.memoryRoot;
  if (!fileSystemPort || !memoryRoot) return undefined;
  const indexPath = join(memoryRoot, MEMORY_INDEX_FILE_NAME);
  try {
    if (input.abortSignal?.aborted) return undefined;
    const localSafe = await verifyMemoryIndexLeafNoFollow(indexPath, memoryRoot);
    if (!localSafe) return undefined;

    const read = await fileSystemPort.readTextFile(
      { path: indexPath, trace: input.traceContext },
      { signal: input.abortSignal },
    );
    const formatted = formatProjectMemoryIndexContent(read.content);
    if (!formatted) return undefined;
    return {
      path: indexPath,
      content: read.content,
      offset: undefined,
      limit: undefined,
      isPartialView: formatted !== read.content,
      readAt: runtime.now(),
      revisionId: read.revision?.id,
      mtimeMs: normalizeReadFileStateMtimeMs(read.revision?.mtimeMs),
      sizeBytes: read.sizeBytes,
      seededFromContext: true,
    };
  } catch (error) {
    if (input.abortSignal?.aborted) throw error;
    return undefined;
  }
}

async function evaluatePostCompactReadDenyReason(input: {
  approvalControls: Awaited<ReturnType<typeof resolveApprovalControls>>;
  caseInsensitivePaths: boolean;
  filePath: string;
  guardDeps: {
    executionPort: AgentRuntimeInternal["executionPort"];
    fileSystemPort: NonNullable<AgentRuntimeInternal["fileSystemPort"]>;
    getMemoryRoot: () => string | undefined;
    getWorkingDirectory: () => string;
    getWorkspaceRoot: () => string;
    registry: AgentRuntimeInternal["registry"];
    workspaceIdentity: string | undefined;
  };
  mode: ReturnType<AgentRuntimeInternal["getMode"]>;
  planEnabled: boolean | undefined;
  projectRules: PermissionRuleset | null;
  readEntry: NonNullable<ReturnType<AgentRuntimeInternal["registry"]["get"]>>;
  requestedPath: string | undefined;
  runtime: AgentRuntimeInternal;
  runtimeScope: "main" | "subagent";
}): Promise<string | undefined> {
  const canonicalRealPath = await resolveCandidateRealPath(input.guardDeps.fileSystemPort, input.filePath);
  const pathForms = uniqueDefinedPaths([input.filePath, canonicalRealPath, input.requestedPath]);
  const capabilityContext = {
    runtimeScope: input.runtimeScope,
    sessionId: String(input.runtime.sessionId),
    workingDirectory: input.runtime.workingDirectory,
    workspaceRoot: input.runtime.workspaceRoot,
  };

  for (const candidate of uniqueDefinedPaths([input.filePath, input.requestedPath])) {
    const linkRefusal = await resolveFileLinkRefusal(input.guardDeps, READ_TOOL_NAME, {
      file_path: candidate,
    });
    if (linkRefusal) return linkRefusal.ruleId;
  }

  for (const candidate of pathForms) {
    const toolInput = { file_path: candidate };
    const rulePolicy = input.readEntry.resolvePermissionRulePolicy?.(toolInput, capabilityContext);
    const decision = input.runtime.permissionService.checkPermission(
      {
        toolName: READ_TOOL_NAME,
        input: toolInput,
        riskLevel: input.readEntry.metadata.riskLevel,
        mode: input.mode,
        planEnabled: input.planEnabled,
        workingDirectory: input.runtime.workingDirectory,
        ...(input.caseInsensitivePaths ? { caseInsensitivePaths: true } : {}),
      },
      resolveRuntimePermissionCapability(input.readEntry, toolInput, capabilityContext),
      input.projectRules,
      rulePolicy,
    );
    if (decision.decision === "deny") return decision.ruleId ?? "permission.deny";

    const denyRead = await denyReadRefusal(
      input.guardDeps,
      input.approvalControls,
      READ_TOOL_NAME,
      toolInput,
    );
    if (denyRead) return "path.denyRead";

    const privateTargets = await resolvePrivateStateTargets(
      input.guardDeps,
      READ_TOOL_NAME,
      toolInput,
    );
    if (privateTargets.length > 0) return "path.orvletPrivateState";

    const secretTargets = await resolveSecretReadTargets(
      input.guardDeps,
      READ_TOOL_NAME,
      toolInput,
    );
    if (uncoveredSecretPaths(secretTargets, input.projectRules).length > 0) {
      return "path.secretFile";
    }

    if (input.approvalControls.outsideReads === "block") {
      const externalTargets = await resolveExternalDirectoryTargets(
        input.guardDeps,
        READ_TOOL_NAME,
        toolInput,
      );
      if (uncoveredExternalDirectories(externalTargets, input.projectRules, []).length > 0) {
        return "path.externalDirectory.blocked";
      }
    }
  }

  return undefined;
}

async function resolveCandidateRealPath(
  fileSystemPort: NonNullable<AgentRuntimeInternal["fileSystemPort"]>,
  filePath: string,
): Promise<string | undefined> {
  try {
    return await realpath(filePath);
  } catch {
    try {
      const info = await fileSystemPort.stat({ path: filePath });
      return info.realPath;
    } catch {
      return undefined;
    }
  }
}

async function loadRuntimeProjectPermissionRules(
  runtime: AgentRuntimeInternal,
): Promise<PermissionRuleset | null> {
  if (!runtime.sessionStore) return null;
  const session = await runtime.sessionStore.getSession(runtime.sessionId);
  const projectId = session?.projectID;
  if (!projectId) return null;
  return runtime.sessionStore.getProjectPermission(projectId);
}

async function verifyMemoryIndexLeafNoFollow(
  indexPath: string,
  memoryRoot: string,
): Promise<boolean> {
  let leaf;
  try {
    leaf = await lstat(indexPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  if (leaf.isSymbolicLink() || !leaf.isFile()) return false;
  let canonicalParent: string;
  let canonicalRoot: string;
  try {
    canonicalParent = await realpath(dirname(indexPath));
    canonicalRoot = await realpath(memoryRoot);
  } catch {
    return false;
  }
  if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(`${canonicalRoot}${sep}`)) {
    return false;
  }
  if (typeof constants.O_NOFOLLOW !== "number") return true;
  const canonicalLeaf = join(canonicalParent, basename(indexPath));
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(canonicalLeaf, flags);
    const fdStat = await handle.stat();
    return fdStat.isFile() && fdStat.dev === leaf.dev && fdStat.ino === leaf.ino;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function logSkippedFileRestore(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  error: unknown,
  filePath?: string,
): void {
  runtime.logger?.warn("Post-compact file restore skipped a file", {
    ...traceContextToLogContext(traceContext),
    errorCode: (error as { code?: unknown } | null)?.code,
    event: "compact.file_restore.skipped",
    filePath,
    module: "core.runtime",
    status: "failed",
  });
}

function uniqueDefinedPaths(paths: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of paths) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}
