// Reads the workspace marker a /handoff brief records and checks a sent brief for drift
// (specs/session-continuation-commands.md, row 1698). Reads only through the task workspace's own
// Git and file services; any failure yields a marker without a head, which reports "unknown".
import type { IFileService, IGitService } from "@orvlet/services";
import {
  appendHandoffDriftSection,
  createHandoffWorkspaceMarker,
  evaluateHandoffFirstMessageDrift,
  hasHandoffDriftSection,
  HANDOFF_MARKER_MAX_FILES,
  parseHandoffWorkspaceMarker,
  type HandoffDriftReport,
  type HandoffWorkspaceMarker,
} from "@orvlet/shared";

export type HandoffMarkerServices = {
  gitService: Pick<IGitService, "getRepositorySummary" | "getCommitGraph" | "getChanges">;
  fileService: Pick<IFileService, "readTextFile">;
};

const MAX_FILE_BYTES = 256 * 1024;
const HEAD_SEARCH_COMMITS = 200;

function joinWorkspacePath(workspacePath: string, relative: string): string {
  return `${workspacePath.replace(/[\\/]+$/u, "")}/${relative}`;
}

async function readHead(services: HandoffMarkerServices, workspacePath: string): Promise<string | null> {
  const graph = await services.gitService.getCommitGraph({ workspacePath, maxCount: HEAD_SEARCH_COMMITS });
  const head = graph.commits.find((commit) => commit.refs.some((ref) => ref.kind === "head"));
  return head?.hash ?? null;
}

async function readChangedPaths(services: HandoffMarkerServices, workspacePath: string): Promise<string[]> {
  const lists = await Promise.all(
    (["unstaged", "staged"] as const).map((sourceId) =>
      services.gitService.getChanges({ workspacePath, sourceId }).catch(() => []),
    ),
  );
  return lists.flat().map((change) => change.workspaceRelativePath).filter((path) => Boolean(path));
}

/**
 * The current marker for the given touched paths plus the workspace's staged and unstaged changes.
 * Binary, missing, oversized or unreadable files are recorded with an empty hash and no symbols.
 */
export async function readHandoffWorkspaceMarker(
  services: HandoffMarkerServices,
  workspacePath: string,
  touchedPaths: readonly string[],
): Promise<HandoffWorkspaceMarker> {
  let summary: Awaited<ReturnType<HandoffMarkerServices["gitService"]["getRepositorySummary"]>> | null = null;
  try {
    summary = await services.gitService.getRepositorySummary({ workspacePath });
  } catch {
    summary = null;
  }
  if (!summary || !summary.isGitAvailable || !summary.isRepository) {
    return createHandoffWorkspaceMarker({ headSha: null });
  }
  const headSha = await readHead(services, workspacePath).catch(() => null);
  const changed = await readChangedPaths(services, workspacePath);
  const paths = [...new Set([...touchedPaths, ...changed])].slice(0, HANDOFF_MARKER_MAX_FILES);
  const fileContents: Record<string, string> = {};
  const fileHashes: Record<string, string> = {};
  for (const relative of paths) {
    try {
      const slice = await services.fileService.readTextFile({
        path: joinWorkspacePath(workspacePath, relative),
        offset: 0,
        length: MAX_FILE_BYTES,
      });
      if (slice.isBinary || slice.truncated) fileHashes[relative] = `size:${slice.totalBytes}`;
      else fileContents[relative] = slice.content;
    } catch {
      // Deleted or unreadable: recorded as absent so a later re-creation shows up as drift.
      fileHashes[relative] = "missing";
    }
  }
  return createHandoffWorkspaceMarker({
    headSha,
    branch: summary.branchName,
    dirty: summary.isDirty,
    fileContents,
    fileHashes,
    symbols: Object.fromEntries(Object.keys(fileHashes).map((path) => [path, []])),
  });
}

export interface HandoffSendCheck {
  text: string;
  report: HandoffDriftReport | null;
}

/**
 * For an outgoing message that carries a handoff marker: reads the current workspace, appends the
 * drift section and notifies the user. Other messages (and already checked ones) pass unchanged.
 * Never throws; a failed read reports "unknown".
 */
export async function checkHandoffDriftBeforeSend(
  text: string,
  services: HandoffMarkerServices | null,
  workspacePath: string,
  notify: (message: string) => void,
): Promise<HandoffSendCheck> {
  if (hasHandoffDriftSection(text)) return { text, report: null };
  const recorded = parseHandoffWorkspaceMarker(text);
  if (!recorded) return { text, report: null };
  let current: HandoffWorkspaceMarker | null = null;
  if (services) {
    try {
      current = await readHandoffWorkspaceMarker(services, workspacePath, Object.keys(recorded.files));
    } catch {
      current = null;
    }
  }
  const report = evaluateHandoffFirstMessageDrift(text, current);
  notify(report.summary);
  return { text: appendHandoffDriftSection(text, report), report };
}
