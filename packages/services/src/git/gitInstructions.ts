// Commit and pull request instructions (specs/commit-and-pr-instructions.md). The Host reads the
// user's texts from settings and the project's files from the workspace it owns; project files count
// only for a local workspace whose folder trust allows automation.
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  GIT_INSTRUCTIONS_MAX_CHARS,
  PROJECT_COMMIT_INSTRUCTIONS_FILE,
  PROJECT_PULL_REQUEST_INSTRUCTIONS_FILE,
  type AppSettings,
  type GitInstructionsView,
  type GitProjectInstructionsFile,
} from "@orvlet/shared";
import type { WorkspaceInstructionContributor } from "#src/workspace-instructions/workspaceInstructions.js";

export const GIT_INSTRUCTIONS_CONTRIBUTOR_ID = "git-instructions";
const TRUNCATED_MARKER = "\n[truncated]";

export interface GitInstructionsTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface GitInstructionsReader {
  read(target: GitInstructionsTarget): Promise<GitInstructionsView>;
}

export interface GitInstructionsReaderOptions {
  settings: { get(): Promise<Pick<AppSettings, "gitWorkflow">> };
  /** Folder trust of this Host; without it project files are never used. */
  folderTrust?: { isAutomationAllowed(target: GitInstructionsTarget): Promise<boolean> };
}

function capText(text: string): { text: string; truncated: boolean } {
  const trimmed = text.replace(/\r\n?/gu, "\n").trim();
  if (trimmed.length <= GIT_INSTRUCTIONS_MAX_CHARS) return { text: trimmed, truncated: false };
  return { text: `${trimmed.slice(0, GIT_INSTRUCTIONS_MAX_CHARS).trimEnd()}${TRUNCATED_MARKER}`, truncated: true };
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function readProjectFile(
  target: GitInstructionsTarget,
  path: string,
  trusted: () => Promise<boolean>,
): Promise<GitProjectInstructionsFile> {
  // A remote identity is never resolved to a local path (the identity rule).
  if (target.workspaceIdentity?.trim()) return { path, status: "not-local", truncated: false };
  const absolute = join(target.workspacePath, path);
  const info = await lstat(absolute).catch(() => null);
  if (!info) return { path, status: "missing", truncated: false };
  if (!info.isFile()) return { path, status: "invalid", truncated: false };
  if (!(await trusted())) return { path, status: "untrusted", truncated: false };
  try {
    const [root, resolved] = await Promise.all([realpath(target.workspacePath), realpath(absolute)]);
    if (!isInside(root, resolved)) return { path, status: "invalid", truncated: false };
    const capped = capText(await readFile(resolved, "utf8"));
    if (!capped.text) return { path, status: "missing", truncated: false };
    return { path, status: "used", truncated: capped.truncated, text: capped.text };
  } catch {
    return { path, status: "invalid", truncated: false };
  }
}

export function createGitInstructionsReader(options: GitInstructionsReaderOptions): GitInstructionsReader {
  return {
    async read(target) {
      const settings = (await options.settings.get()).gitWorkflow;
      let trust: Promise<boolean> | null = null;
      const trusted = () => {
        trust ??= options.folderTrust
          ? options.folderTrust.isAutomationAllowed({ workspacePath: target.workspacePath }).catch(() => false)
          : Promise.resolve(false);
        return trust;
      };
      const [projectCommit, projectPullRequest] = await Promise.all([
        readProjectFile(target, PROJECT_COMMIT_INSTRUCTIONS_FILE, trusted),
        readProjectFile(target, PROJECT_PULL_REQUEST_INSTRUCTIONS_FILE, trusted),
      ]);
      return {
        userCommit: capText(settings?.commitInstructions ?? "").text,
        userPullRequest: capText(settings?.pullRequestInstructions ?? "").text,
        projectCommit,
        projectPullRequest,
      };
    },
  };
}

function combine(user: string, project: GitProjectInstructionsFile): string {
  const parts: string[] = [];
  if (user.trim()) parts.push(user.trim());
  if (project.status === "used" && project.text?.trim()) {
    parts.push(user.trim() ? `Project instructions:\n${project.text.trim()}` : project.text.trim());
  }
  return parts.join("\n\n");
}

/** The commit message instructions (user first, then project), or "" when none apply. */
export function composeCommitInstructions(view: GitInstructionsView): string {
  return combine(view.userCommit, view.projectCommit);
}

/** The pull request instructions (user first, then project), or "" when none apply. */
export function composePullRequestInstructions(view: GitInstructionsView): string {
  return combine(view.userPullRequest, view.projectPullRequest);
}

/** Agent-facing text for the workspace instructions hook, or undefined when nothing applies. */
export function composeGitInstructionsForAgent(view: GitInstructionsView): string | undefined {
  const commit = composeCommitInstructions(view);
  const pullRequest = composePullRequestInstructions(view);
  if (!commit && !pullRequest) return undefined;
  return [
    "These instructions only shape the text of commit messages and pull requests. They never permit committing, pushing or opening a pull request by themselves; the user's request and tool approvals still decide that.",
    ...(commit ? ["", "When you write a Git commit message, follow these instructions:", commit] : []),
    ...(pullRequest
      ? ["", "When you write a pull request title or description, follow these instructions:", pullRequest]
      : []),
  ].join("\n");
}

export function createGitInstructionsWorkspaceInstructionContributor(
  reader: GitInstructionsReader,
): WorkspaceInstructionContributor {
  return {
    id: GIT_INSTRUCTIONS_CONTRIBUTOR_ID,
    title: "Git commit and pull request instructions",
    async contribute(scope) {
      return composeGitInstructionsForAgent(
        await reader.read({
          workspacePath: scope.workspacePath,
          ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
        }),
      );
    },
  };
}
