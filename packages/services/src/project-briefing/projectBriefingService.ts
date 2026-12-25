// Host implementation of IProjectBriefingService (specs/project-briefing.md): collects the facts of a
// project since the user was last caught up (Git at read trust, watched pull requests, tasks), renders
// them as Markdown and, when asked, has the chosen model summarize exactly that Markdown through the
// workspace agent's provider path. Nothing is written into the project.
import {
  PROJECT_BRIEFING_DEFAULT_WINDOW_MS,
  PROJECT_BRIEFING_MAX_TASKS,
  PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS,
  PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS,
  PROJECT_BRIEFING_PR_DIFF_EXCERPT_CHARS,
  PROJECT_BRIEFING_QUERY_SOURCE,
  PROJECT_BRIEFING_SUMMARY_MAX_OUTPUT_TOKENS,
  PROJECT_BRIEFING_TASK_EXCERPT_CHARS,
  buildProjectBriefingSummaryMessages,
  renderProjectBriefingMarkdown,
  type ProjectBriefingFacts,
  type ProjectBriefingPullRequest,
  type ProjectBriefingPullRequests,
  type ProjectBriefingResult,
  type ProjectBriefingSinceSource,
  type ProjectBriefingTask,
} from "@orvlet/shared/project-briefing";
import { modelVisibleMessages, type GitHubPullRequestDetails, type GitHubResult, type OrvletTaskMeta, type PullRequestWatchView } from "@orvlet/shared";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";
import type { OrvletAgentGenerateWorkspaceTextParams } from "#src/orvlet-agent/orvletAgent.js";
import type { IProjectBriefingService, ProjectBriefingRequest } from "./projectBriefing.js";
import { collectBriefingGit, type BriefingGitRunner } from "./projectBriefingGit.js";
import type { ProjectBriefingStore } from "./projectBriefingStore.js";

const PULL_REQUESTS_READ_ERROR = "Watched pull requests could not be read.";
const PULL_REQUEST_DETAILS_READ_ERROR = "Pull request details could not be read.";
const PULL_REQUEST_DIFF_READ_ERROR = "Pull request diff could not be read.";
const SUMMARY_READ_ERROR = "The selected model could not summarize this briefing.";

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A stored message as the agent returns it: only role, text parts and the privacy semantics are read. */
export interface BriefingMessage {
  info: { role: string; semantics?: { source?: string; providerVisibility?: string } };
  parts: ReadonlyArray<{ type: string; text?: string }>;
}

export interface ProjectBriefingWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ProjectBriefingPullRequestRequest extends ProjectBriefingWorkspaceScope {
  number: number;
}

export interface ProjectBriefingPullRequestReader {
  list(scope: ProjectBriefingWorkspaceScope): Promise<PullRequestWatchView[]>;
  details(request: ProjectBriefingPullRequestRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  diff?(request: ProjectBriefingPullRequestRequest): Promise<GitHubResult<{ text: string; truncated: boolean }>>;
}

export interface ProjectBriefingPullRequestWatchPort {
  listWatches(scope: ProjectBriefingWorkspaceScope): Promise<PullRequestWatchView[]>;
}

export interface ProjectBriefingGitHubPort {
  getPullRequestDetails(request: ProjectBriefingPullRequestRequest): Promise<GitHubResult<GitHubPullRequestDetails>>;
  getPullRequestDiff?(request: ProjectBriefingPullRequestRequest): Promise<GitHubResult<{ text: string; truncated: boolean }>>;
}

/** Compose the watched PR and GitHub adapters for the owning Host's briefing service. */
export function createProjectBriefingPullRequestPort(
  watch: ProjectBriefingPullRequestWatchPort | undefined,
  github: ProjectBriefingGitHubPort | undefined,
): ProjectBriefingPullRequestReader | null {
  if (!watch || !github) return null;
  const getPullRequestDiff = github.getPullRequestDiff;
  return {
    list: (scope) => watch.listWatches(scope),
    details: (request) => github.getPullRequestDetails(request),
    ...(getPullRequestDiff
      ? { diff: (request) => getPullRequestDiff.call(github, request) }
      : {}),
  };
}

export interface ProjectBriefingPorts {
  git: BriefingGitRunner;
  store: ProjectBriefingStore;
  tasks: {
    list(scope: { workspacePath: string; workspaceIdentity?: string }): Promise<OrvletTaskMeta[]>;
    messages(target: { workspacePath: string; workspaceIdentity?: string; sessionId: string }): Promise<BriefingMessage[]>;
  };
  /** Watched pull requests; absent on hosts without the watch (remote and web hosts). */
  pullRequests?: () => ProjectBriefingPullRequestReader | null;
  generateText(params: OrvletAgentGenerateWorkspaceTextParams): Promise<{ text: string }>;
  now?: () => number;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
}

export class ProjectBriefingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectBriefingRequestError";
  }
}

function validate(request: ProjectBriefingRequest): ProjectBriefingRequest & { workspaceKey: string } {
  if (!request || typeof request !== "object") throw new ProjectBriefingRequestError("The briefing request is not valid.");
  if (typeof request.workspacePath !== "string" || !request.workspacePath.trim()) {
    throw new ProjectBriefingRequestError("A project folder is required.");
  }
  if (request.since !== undefined && (typeof request.since !== "number" || !Number.isFinite(request.since) || request.since <= 0)) {
    throw new ProjectBriefingRequestError("The start of the period is not valid.");
  }
  const selection = request.selection;
  if (selection !== undefined && (typeof selection?.providerId !== "string" || typeof selection.modelId !== "string" || !selection.providerId || !selection.modelId)) {
    throw new ProjectBriefingRequestError("The model selection is not valid.");
  }
  const identity = typeof request.workspaceIdentity === "string" ? request.workspaceIdentity.trim() : "";
  return {
    workspacePath: request.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    ...(request.since !== undefined ? { since: request.since } : {}),
    ...(selection ? { selection } : {}),
    // Workspace identity rule: a path alone is never a remote workspace identity.
    workspaceKey: identity || request.workspacePath,
  };
}

function lastAssistantExcerpt(messages: readonly BriefingMessage[]): string {
  // Private `!!` commands and their output are never part of a briefing.
  const visible = modelVisibleMessages(messages);
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const message = visible[index]!;
    if (message.info.role !== "assistant") continue;
    const text = message.parts
      .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
      .join("\n")
      .replace(/\s+/gu, " ")
      .trim();
    if (!text) continue;
    return text.length > PROJECT_BRIEFING_TASK_EXCERPT_CHARS ? `${text.slice(0, PROJECT_BRIEFING_TASK_EXCERPT_CHARS - 1)}…` : text;
  }
  return "";
}

export function createProjectBriefingService(ports: ProjectBriefingPorts): IProjectBriefingService {
  const now = ports.now ?? Date.now;

  async function resolveSince(request: ReturnType<typeof validate>): Promise<{ since: number; source: ProjectBriefingSinceSource }> {
    if (request.since !== undefined) return { since: request.since, source: "requested" };
    const last = await ports.store.lastBriefingAt(request.workspaceKey);
    if (last !== undefined) return { since: last, source: "last-briefing" };
    return { since: now() - PROJECT_BRIEFING_DEFAULT_WINDOW_MS, source: "default" };
  }

  async function collectPullRequests(scope: { workspacePath: string; workspaceIdentity?: string }): Promise<ProjectBriefingPullRequests> {
    const port = ports.pullRequests?.() ?? null;
    if (!port) return { available: false, reason: "Watched pull requests are available for local projects." };
    const watches = (await port.list(scope)).slice().sort((left, right) =>
      compareStableText(left.repository.host, right.repository.host)
      || compareStableText(left.repository.owner, right.repository.owner)
      || compareStableText(left.repository.repo, right.repository.repo)
      || left.number - right.number
      || compareStableText(left.watchId, right.watchId));
    const selectedWatches = watches.slice(0, PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS);
    const items: ProjectBriefingPullRequest[] = [];
    let openDiffsRead = 0;
    for (const watch of selectedWatches) {
      // Only pull requests the user already watches are read, one request each, no retries.
      const read = await port.details({ ...scope, number: watch.number }).catch(() => ({
        ok: false as const,
        error: { code: "failed" as const, message: PULL_REQUEST_DETAILS_READ_ERROR },
      }));
      const facts = watch.facts;
      if (read.ok) {
        let diff: ProjectBriefingPullRequest["diff"];
        let diffError: string | undefined;
        if (read.value.state === "open" && port.diff) {
          if (openDiffsRead >= PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS) {
            diffError = `Only the first ${PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS} watched open pull-request diffs are included.`;
          } else {
            openDiffsRead += 1;
            const diffRead = await port.diff({ ...scope, number: watch.number }).catch(() => ({
              ok: false as const,
              error: { code: "failed" as const, message: PULL_REQUEST_DIFF_READ_ERROR },
            }));
            if (diffRead.ok) {
              const redacted = redactSecretTextWithCount(diffRead.value.text);
              const text = redacted.text.slice(0, PROJECT_BRIEFING_PR_DIFF_EXCERPT_CHARS).trimEnd();
              diff = {
                text,
                truncated: diffRead.value.truncated || redacted.text.length > text.length,
                redactions: redacted.redactions,
              };
            } else {
              diffError = PULL_REQUEST_DIFF_READ_ERROR;
            }
          }
        }
        items.push({
          number: watch.number,
          title: read.value.title,
          url: read.value.url || watch.url,
          state: read.value.state,
          isDraft: read.value.isDraft,
          reviewDecision: read.value.reviewDecision,
          mergeable: read.value.mergeable,
          status: watch.status,
          ...(diff ? { diff } : {}),
          ...(diffError ? { diffError } : {}),
        });
      } else {
        items.push({
          number: watch.number,
          title: `Pull request #${watch.number}`,
          url: watch.url,
          state: facts?.state ?? "unknown",
          isDraft: facts?.isDraft ?? false,
          reviewDecision: facts?.reviewDecision ?? null,
          mergeable: facts?.mergeable ?? null,
          status: watch.status,
          error: PULL_REQUEST_DETAILS_READ_ERROR,
        });
      }
    }
    return { available: true, items, itemsOmitted: Math.max(0, watches.length - selectedWatches.length) };
  }

  async function collectTasks(scope: { workspacePath: string; workspaceIdentity?: string }, since: number): Promise<{ tasks: ProjectBriefingTask[]; omitted: number }> {
    const all = (await ports.tasks.list(scope))
      .filter((task) => !task.parentTaskId && task.updatedAt >= since)
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const chosen = all.slice(0, PROJECT_BRIEFING_MAX_TASKS);
    const tasks: ProjectBriefingTask[] = [];
    for (const task of chosen) {
      const messages = await ports.tasks.messages({ ...scope, sessionId: task.taskId }).catch(() => [] as BriefingMessage[]);
      tasks.push({ taskId: task.taskId, title: task.title, updatedAt: task.updatedAt, excerpt: lastAssistantExcerpt(messages) });
    }
    return { tasks, omitted: Math.max(0, all.length - chosen.length) };
  }

  return {
    async build(rawRequest): Promise<ProjectBriefingResult> {
      const request = validate(rawRequest);
      const scope = { workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}) };
      const started = now();
      const { since, source } = await resolveSince(request);
      const [git, pullRequests, tasks] = await Promise.all([
        collectBriefingGit(ports.git, request.workspacePath, since),
        collectPullRequests(scope).catch(() => ({
          available: false as const,
          reason: PULL_REQUESTS_READ_ERROR,
        })),
        collectTasks(scope, since).catch(() => ({ tasks: [], omitted: 0 })),
      ]);
      const facts: ProjectBriefingFacts = {
        version: 1,
        workspaceKey: request.workspaceKey,
        since,
        sinceSource: source,
        builtAt: now(),
        git,
        pullRequests,
        tasks: tasks.tasks,
        tasksOmitted: tasks.omitted,
      };
      const markdown = renderProjectBriefingMarkdown(facts);
      const result: ProjectBriefingResult = { facts, markdown };
      if (request.selection) {
        try {
          const answer = await ports.generateText({
            ...scope,
            selection: request.selection,
            messages: buildProjectBriefingSummaryMessages(markdown),
            querySource: PROJECT_BRIEFING_QUERY_SOURCE,
            maxOutputTokens: PROJECT_BRIEFING_SUMMARY_MAX_OUTPUT_TOKENS,
          } as OrvletAgentGenerateWorkspaceTextParams);
          result.summary = { text: answer.text.trim(), model: `${request.selection.providerId}/${request.selection.modelId}` };
        } catch {
          result.summaryError = SUMMARY_READ_ERROR;
        }
      }
      await ports.store.recordBriefing(request.workspaceKey, facts.builtAt);
      // Counts and durations only.
      ports.logger?.info("Project briefing built", {
        commits: git.available ? git.commits.length : 0,
        pullRequests: pullRequests.available ? pullRequests.items.length : 0,
        sourceExcerpts: git.available ? (git.sourceExcerpts?.length ?? 0) : 0,
        tasks: tasks.tasks.length,
        summarized: Boolean(result.summary),
        durationMs: now() - started,
      });
      return result;
    },
  };
}
