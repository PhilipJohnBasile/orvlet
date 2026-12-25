// Resolves Core Spotlight content continuation targets (knowledge collections, meeting notes,
// artifacts) strictly through their current local owners (specs/shortcuts-and-spotlight.md, MAC-07).
// Pure and testable: all host services and window state are passed via ports.
import type { IArtifactService, IFileService, IKnowledgeService, IOrvletTaskService } from "@orvlet/services";
import {
  isValidSpotlightOpaqueId,
  type SpotlightContinuationTarget,
} from "@orvlet/shared/shortcuts-spotlight";
import {
  MEETING_NOTE_DIGEST_PATTERN,
  MEETING_NOTE_FILENAME_PATTERN,
  canonicalSpotlightWorkspaceKey,
  computeMeetingNoteSpotlightId,
  isLocalSpotlightWorkspace,
  isRemoteSpotlightWorkspaceKey,
  parseArtifactSpotlightItemId,
  type SpotlightWorkspaceCandidate,
} from "./spotlightContentIds.js";

export type SpotlightContentTarget = Exclude<SpotlightContinuationTarget, { kind: "task" }>;

export const SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE =
  "That Spotlight item is no longer available in this workspace.";
export const SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE =
  "More than one local item matched that Spotlight result, so Orvlet did not open it.";
export const SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE =
  "That Spotlight item belongs to a remote workspace and is not available locally.";

export interface SpotlightTaskLocationCandidate {
  readonly taskId: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
}

/** Collects task-location candidates from live indexes, query caches, and workspace session state. Pure. */
export function collectSpotlightTaskCandidates(sources: {
  readonly indexes: ReadonlyArray<{
    readonly workspacePath: string;
    readonly workspaceIdentity?: string;
    readonly endpointKey?: string;
    readonly sessions: ReadonlyArray<{ readonly sessionId: string }>;
  }>;
  readonly cachedTasks: ReadonlyArray<{
    readonly taskId: string;
    readonly workspacePath: string;
    readonly workspaceIdentity?: string;
    readonly remoteSessionId?: string;
  }>;
  readonly sessionWorkspaces: Readonly<
    Record<
      string,
      {
        readonly activeTaskId?: string | null;
        readonly taskListCache?: ReadonlyArray<{
          readonly taskId: string;
          readonly workspacePath: string;
          readonly workspaceIdentity?: string;
          readonly remoteSessionId?: string;
        }> | null;
      }
    >
  >;
}): SpotlightTaskLocationCandidate[] {
  const candidates: SpotlightTaskLocationCandidate[] = [];
  for (const index of sources.indexes) {
    for (const session of index.sessions) {
      candidates.push({
        taskId: session.sessionId,
        workspacePath: index.workspacePath,
        ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
        ...(index.endpointKey ? { remoteSessionId: index.endpointKey } : {}),
      });
    }
  }
  for (const task of sources.cachedTasks) {
    candidates.push({
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      ...(task.remoteSessionId ? { remoteSessionId: task.remoteSessionId } : {}),
    });
  }
  for (const [storeKey, workspaceState] of Object.entries(sources.sessionWorkspaces)) {
    for (const task of workspaceState.taskListCache ?? []) {
      candidates.push({
        taskId: task.taskId,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
        ...(task.remoteSessionId ? { remoteSessionId: task.remoteSessionId } : {}),
      });
    }
    if (workspaceState.activeTaskId) {
      const isRemoteKey = isRemoteSpotlightWorkspaceKey(storeKey);
      candidates.push({
        taskId: workspaceState.activeTaskId,
        workspacePath: storeKey,
        ...(isRemoteKey ? { workspaceIdentity: storeKey } : {}),
      });
    }
  }
  return candidates;
}

export interface SpotlightContinuationResolverPorts {
  /** Open workspace tabs in this window (remote tabs included so remote matches stay refused). */
  readonly workspaces: readonly SpotlightWorkspaceCandidate[];
  /** Known tasks from live indexes, caches, and session state. */
  readonly tasks: readonly SpotlightTaskLocationCandidate[];
  /** Optional window controller lookup for tasks outside the loaded sidebar cache. */
  readonly findControllerTask?: (target: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
  }) => unknown;
  /** Local Host knowledge service (never a remote workspace service). */
  readonly knowledgeService?: Pick<IKnowledgeService, "listCollections"> | null;
  /** Local Host file service (never a remote workspace service). */
  readonly fileService?: Pick<IFileService, "resolvePath" | "readdir"> | null;
  /** Local Host artifact service (never a remote workspace service). */
  readonly artifactService?: Pick<IArtifactService, "listArtifacts"> | null;
  /** Optional Local Host task metadata lookup for cold/unloaded local tasks. */
  readonly taskService?: Pick<IOrvletTaskService, "getTaskMeta"> | null;
  /** False when the host cannot render artifacts in the side pane. */
  readonly artifactsAvailable?: boolean;
}

export type ResolvedSpotlightContentTarget =
  | {
      kind: "knowledgeCollection";
      collectionId: string;
      name: string;
    }
  | {
      kind: "meetingNote";
      workspacePath: string;
      workspaceIdentity?: string;
      workspaceKey: string;
      filePath: string;
      fileName: string;
      title: string;
    }
  | {
      kind: "artifact";
      taskId: string;
      artifactId: string;
      workspacePath: string;
      workspaceIdentity?: string;
      workspaceKey: string;
      artifactPath: string;
      title: string;
    };

export type SpotlightResolutionUnavailableReason =
  | "invalid"
  | "not-found"
  | "ambiguous"
  | "remote-refused"
  | "service-unavailable";

export type SpotlightContentResolutionResult =
  | { status: "resolved"; target: ResolvedSpotlightContentTarget }
  | {
      status: "unavailable";
      reason: SpotlightResolutionUnavailableReason;
      message: string;
    };

function unavailable(
  reason: SpotlightResolutionUnavailableReason,
  message = SPOTLIGHT_ITEM_UNAVAILABLE_MESSAGE,
): SpotlightContentResolutionResult {
  return { status: "unavailable", reason, message };
}

function uniqueLocalWorkspaces(
  workspaces: readonly SpotlightWorkspaceCandidate[],
  options: { allowNoProject: boolean },
): Map<string, { workspacePath: string; workspaceIdentity?: string; workspaceKey: string }> {
  const result = new Map<
    string,
    { workspacePath: string; workspaceIdentity?: string; workspaceKey: string }
  >();
  for (const workspace of workspaces) {
    if (!isLocalSpotlightWorkspace(workspace, options)) continue;
    const workspaceIdentity = workspace.workspaceIdentity?.trim() || undefined;
    const workspaceKey = canonicalSpotlightWorkspaceKey({
      workspacePath: workspace.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
    if (!result.has(workspaceKey)) {
      result.set(workspaceKey, {
        workspacePath: workspace.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        workspaceKey,
      });
    }
  }
  return result;
}

async function resolveKnowledgeCollection(
  id: string,
  ports: SpotlightContinuationResolverPorts,
): Promise<SpotlightContentResolutionResult> {
  if (!ports.knowledgeService) return unavailable("service-unavailable");
  try {
    const listing = await ports.knowledgeService.listCollections({ workspace: null });
    if (listing.storeError) return unavailable("service-unavailable");
    if (listing.remoteWorkspace === true) {
      return unavailable("remote-refused", SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE);
    }
    const matches = listing.collections.filter((collection) => collection.id === id);
    if (matches.length === 0) return unavailable("not-found");
    if (matches.length > 1) return unavailable("ambiguous", SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE);
    const match = matches[0]!;
    return {
      status: "resolved",
      target: {
        kind: "knowledgeCollection",
        collectionId: match.id,
        name: match.name,
      },
    };
  } catch {
    return unavailable("service-unavailable");
  }
}

async function resolveMeetingNote(
  id: string,
  ports: SpotlightContinuationResolverPorts,
): Promise<SpotlightContentResolutionResult> {
  if (!MEETING_NOTE_DIGEST_PATTERN.test(id)) return unavailable("not-found");
  const files = ports.fileService;
  if (!files) return unavailable("service-unavailable");

  const localProjects = uniqueLocalWorkspaces(ports.workspaces, { allowNoProject: false });
  const matches: Array<Extract<ResolvedSpotlightContentTarget, { kind: "meetingNote" }>> = [];

  for (const workspace of localProjects.values()) {
    try {
      const root = await files.resolvePath({ path: workspace.workspacePath });
      const children = await files.readdir({ path: root });
      const directory = children.find(
        (entry) =>
          entry.name === "meeting-notes" &&
          entry.type === "directory" &&
          !entry.isSymbolicLink,
      );
      if (!directory) continue;
      const expectedDir = `${root.replace(/\/$/u, "")}/meeting-notes`;
      if ((await files.resolvePath({ path: directory.path })) !== expectedDir) continue;
      const notes = await files.readdir({ path: expectedDir });
      for (const entry of notes) {
        if (
          entry.type !== "file" ||
          entry.isSymbolicLink ||
          !MEETING_NOTE_FILENAME_PATTERN.test(entry.name)
        ) {
          continue;
        }
        const digest = await computeMeetingNoteSpotlightId(workspace.workspaceKey, entry.name);
        if (digest !== id) continue;
        const resolvedFile = await files.resolvePath({ path: entry.path });
        if (resolvedFile !== `${expectedDir}/${entry.name}`) continue;
        matches.push({
          kind: "meetingNote",
          workspacePath: workspace.workspacePath,
          ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
          workspaceKey: workspace.workspaceKey,
          filePath: resolvedFile,
          fileName: entry.name,
          title: entry.name.slice(0, -3),
        });
      }
    } catch {
      // One unreadable workspace directory must not prevent resolving another open local workspace.
    }
  }

  if (matches.length === 0) return unavailable("not-found");
  if (matches.length > 1) return unavailable("ambiguous", SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE);
  return { status: "resolved", target: matches[0]! };
}

async function resolveArtifact(
  id: string,
  ports: SpotlightContinuationResolverPorts,
): Promise<SpotlightContentResolutionResult> {
  const parsed = parseArtifactSpotlightItemId(id);
  if (!parsed) return unavailable("invalid");
  if (ports.artifactsAvailable === false || !ports.artifactService) {
    return unavailable("service-unavailable");
  }

  const localWorkspaces = uniqueLocalWorkspaces(ports.workspaces, { allowNoProject: true });
  const matchedOwners = new Map<
    string,
    { workspacePath: string; workspaceIdentity?: string; workspaceKey: string }
  >();
  let sawRemoteMatch = false;

  for (const candidate of ports.tasks) {
    if (candidate.taskId !== parsed.taskId) continue;
    if (
      candidate.remoteSessionId ||
      isRemoteSpotlightWorkspaceKey(candidate.workspaceIdentity) ||
      isRemoteSpotlightWorkspaceKey(candidate.workspacePath)
    ) {
      sawRemoteMatch = true;
      continue;
    }
    const candidateKey = canonicalSpotlightWorkspaceKey(candidate);
    const localTab = localWorkspaces.get(candidateKey);
    if (localTab && localTab.workspacePath === candidate.workspacePath) {
      matchedOwners.set(candidateKey, localTab);
    }
  }

  if (ports.findControllerTask) {
    for (const [key, workspace] of localWorkspaces) {
      if (matchedOwners.has(key)) continue;
      if (
        ports.findControllerTask({
          workspacePath: workspace.workspacePath,
          ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
          taskId: parsed.taskId,
        })
      ) {
        matchedOwners.set(key, workspace);
      }
    }
  }

  if (matchedOwners.size === 0 && !sawRemoteMatch && ports.taskService) {
    for (const [key, workspace] of localWorkspaces) {
      try {
        const meta = await ports.taskService.getTaskMeta({
          taskId: parsed.taskId,
          workspacePath: workspace.workspacePath,
          ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        });
        if (
          meta &&
          meta.taskId === parsed.taskId &&
          !isRemoteSpotlightWorkspaceKey(meta.workspaceIdentity) &&
          canonicalSpotlightWorkspaceKey(meta) === key
        ) {
          matchedOwners.set(key, workspace);
        }
      } catch {
        // Ignore per-workspace lookup failures so healthy local workspaces can still resolve.
      }
    }
  }

  if (matchedOwners.size > 1) return unavailable("ambiguous", SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE);
  if (matchedOwners.size === 0) {
    return sawRemoteMatch
      ? unavailable("remote-refused", SPOTLIGHT_ITEM_REMOTE_REFUSED_MESSAGE)
      : unavailable("not-found");
  }

  const owner = [...matchedOwners.values()][0]!;
  try {
    const artifacts = await ports.artifactService.listArtifacts({ taskId: parsed.taskId });
    const matches = artifacts.filter((artifact) => artifact.artifactId === parsed.artifactId);
    if (matches.length === 0) return unavailable("not-found");
    if (matches.length > 1) return unavailable("ambiguous", SPOTLIGHT_ITEM_AMBIGUOUS_MESSAGE);
    const artifact = matches[0]!;
    return {
      status: "resolved",
      target: {
        kind: "artifact",
        taskId: parsed.taskId,
        artifactId: artifact.artifactId,
        workspacePath: owner.workspacePath,
        ...(owner.workspaceIdentity ? { workspaceIdentity: owner.workspaceIdentity } : {}),
        workspaceKey: owner.workspaceKey,
        artifactPath: artifact.path,
        title: artifact.title,
      },
    };
  } catch {
    return unavailable("service-unavailable");
  }
}

/**
 * Resolves a non-task Spotlight continuation target through its current local owner.
 * Refuses remote workspaces, stale/deleted items, and ambiguous local matches honestly.
 */
export async function resolveSpotlightContentTarget(
  target: SpotlightContentTarget,
  ports: SpotlightContinuationResolverPorts,
): Promise<SpotlightContentResolutionResult> {
  if (!isValidSpotlightOpaqueId(target.id)) return unavailable("invalid");
  switch (target.kind) {
    case "knowledgeCollection":
      return resolveKnowledgeCollection(target.id, ports);
    case "meetingNote":
      return resolveMeetingNote(target.id, ports);
    case "artifact":
      return resolveArtifact(target.id, ports);
  }
}
