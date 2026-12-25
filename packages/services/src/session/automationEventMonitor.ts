// Event detection for automation triggers. The cron scheduler is the sole owner of claims and dispatch.
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { relative, sep } from "node:path";
import {
  matchesFileChangedTrigger,
  type GitHubCheck,
  type GitHubListPullRequestsRequest,
  type GitHubPullRequest,
  type GitHubRequest,
  type GitHubPullRequestNumberRequest,
  type GitHubResult,
  type GitHubReview,
  type OrvletAutomation,
  type OrvletAutomationEventState,
  type OrvletAutomationEventTriggerKind,
} from "@orvlet/shared";
import type { AutomationCommentSource } from "#src/session/automationCommentSource.js";
import { pollOwnIntervalTrigger } from "#src/session/automationOwnIntervalTriggers.js";
import { createHostReviewRulesLoader, type LoadReviewRules } from "#src/session/automationReviewRules.js";
import type { CheckSandboxProvider } from "#src/git/verifyCommand.js";
import { startAutomationWebhookServer, type AutomationWebhookServer, type AutomationWebhookServerOptions } from "#src/session/automationWebhookServer.js";
import type { GitHubWebhookErrorOwner, GitHubWebhookManagerOptions } from "#src/session/automationGitHubWebhookManager.js";
import { administratorAllowsWebhookIntake, entriesAllowedOnIntake } from "#src/session/automationIntakePolicy.js";
import { createEventEndpoints } from "#src/session/automationWebhookManager.js";
import type { McpEventsClient } from "#src/session/automationMcpEventsClient.js";
import { createAutomationMessageEventMonitor } from "#src/session/automationMessageEventMonitor.js";
import { createAutomationLinearLabelMonitor } from "#src/session/automationLinearLabelMonitor.js";
import type { AutomationLinearIssueSummary } from "@orvlet/shared";
import type { AutomationAppleMailSource } from "#src/session/automationAppleMailSource.js";
import { pollAutomationGitHubTrigger } from "#src/session/automationGitHubPolling.js";

export { githubChecksSignature, reviewSignature } from "#src/session/automationGitHubSignatures.js";

export interface AutomationEventEntry {
  automation: OrvletAutomation;
  eventState: OrvletAutomationEventState;
  running: boolean;
}

export interface AutomationEventFire {
  automation: OrvletAutomation;
  trigger: OrvletAutomationEventTriggerKind;
  /** One English line appended to the prompt. */
  context: string;
  /** Short English description of the event for the task title, e.g. "CI checks failed on #7". */
  summary: string;
  /** Signed delivery consumed atomically with the existing run claim. */
  deliveryId?: string;
}

const EVENT_TASK_TITLE_MAX = 80;

/** Combine the automation title and event summary, capped at 80 characters at a word boundary. */
export function automationEventTaskTitle(automationTitle: string, summary: string): string {
  const name = automationTitle.replace(/\s+/g, " ").trim();
  const event = summary.replace(/\s+/g, " ").trim();
  const title = name && event ? `${name} · ${event}` : name || event;
  if (title.length <= EVENT_TASK_TITLE_MAX) return title;
  const cut = title.slice(0, EVENT_TASK_TITLE_MAX - 1);
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > EVENT_TASK_TITLE_MAX / 2 ? cut.slice(0, boundary) : cut).replace(/[\s·,(]+$/, "")}…`;
}

export interface AutomationEventGitHubPort {
  getPullRequest(request: GitHubRequest): Promise<GitHubResult<GitHubPullRequest | null>>;
  getChecks(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubCheck[]>>;
  getReviews(request: GitHubPullRequestNumberRequest): Promise<GitHubResult<GitHubReview[]>>;
  /** Open pull requests of the project's repository (pull-request-opened triggers). */
  listPullRequests?(request: GitHubListPullRequestsRequest): Promise<GitHubResult<GitHubPullRequest[]>>;
}

export interface AutomationEventStatePort {
  setEventState(automationId: string, state: OrvletAutomationEventState): Promise<void>;
  setEventError(automationId: string, error: string | null, owner?: GitHubWebhookErrorOwner): Promise<void>;
  isRunning(automationId: string): Promise<boolean>;
}

export type AutomationFileWatchFactory = (
  root: string,
  onChange: (absoluteOrRelativePath: string | null) => void,
  onError: (error: Error) => void,
) => { close(): void };

export interface AutomationEventMonitorOptions {
  github: AutomationEventGitHubPort;
  /** gh/glab comment reader for comment-command triggers; without it they never poll. */
  comments?: AutomationCommentSource;
  state: AutomationEventStatePort;
  /**
   * Claims and dispatches a run. Resolves false when the automation was already running (the event
   * was not dispatched); comment-command triggers then retry the same comment at the next poll.
   */
  onFire: (fire: AutomationEventFire) => Promise<boolean | void>;
  readPollIntervalSeconds: () => Promise<number>;
  watchFolder?: AutomationFileWatchFactory;
  /** Port of the local webhook (specs/automation-triggers.md "Local webhook"); without it webhooks never listen. */
  readWebhookPort?: () => Promise<number>;
  startWebhookServer?: (options: AutomationWebhookServerOptions) => Promise<AutomationWebhookServer>;
  /** MCP events client factory (tests); production speaks Streamable HTTP to the server. */
  createMcpEventsClient?: (serverUrl: string) => McpEventsClient;
  githubWebhook?: Omit<GitHubWebhookManagerOptions, "fire" | "reportError" | "now">;
  /** Administrator switch for local webhook intake (row 3125); read on every sync; default reads managed requirements. */
  webhookIntakeAllowed?: () => Promise<boolean>;
  /**
   * One page of a Linear label trigger's issues, read by the Local Host that holds the key
   * (specs/linear-issue-tasks.md); without it Linear label triggers never poll.
   */
  readLinearIssues?: (automationId: string) => Promise<{ issues: AutomationLinearIssueSummary[] | null; error?: string }>;
  /** Tests can provide a read-only Mail source; production uses the existing Apple Data helper. */
  mailSource?: AutomationAppleMailSource | null;
  /** Environment of watcher scripts; defaults to the process environment. */
  watcherEnv?: () => NodeJS.ProcessEnv;
  /** Command sandbox of watcher scripts (tests); defaults to the project's. */
  watcherSandbox?: CheckSandboxProvider;
  /**
   * Repository review rules for pull-request review tasks (specs/change-review.md); defaults to
   * this Host's trusted AGENTS.md chain of the project.
   */
  loadReviewRules?: LoadReviewRules;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => { cancel(): void };
  log?: (level: "info" | "warn", message: string) => void;
}

export interface AutomationEventMonitor {
  /** Reconciles watchers and runs due GitHub polls; called on every scheduler tick. */
  sync(entries: readonly AutomationEventEntry[]): Promise<void>;
  /** Delivers a runtime-validated Slack channel event from Main; direct messages are never routed here. */
  handleSlackChannelMessage(event: unknown): Promise<void>;
  /** Fences new event dispatch and waits for MCP subscription cleanup. */
  dispose(): Promise<void>;
}

const MAX_NAMED_PATHS = 5;
export const GITHUB_TRIGGER_CLI_ERROR = "GitHub triggers need GitHub CLI (gh) signed in for this host.";

function defaultWatchFolder(
  root: string,
  onChange: (path: string | null) => void,
  onError: (error: Error) => void,
): { close(): void } {
  const watcher: FSWatcher = fsWatch(root, { recursive: true, persistent: false }, (_event, filename) => {
    onChange(filename ? filename.toString() : null);
  });
  watcher.on("error", onError);
  return { close: () => watcher.close() };
}

function defaultTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

export function describeChangedPaths(paths: readonly string[]): string {
  const named = paths.slice(0, MAX_NAMED_PATHS).join(", ");
  const rest = paths.length - MAX_NAMED_PATHS;
  return rest > 0 ? `${named} and ${rest} more` : named;
}

interface FileWatchEntry {
  key: string;
  automation: OrvletAutomation;
  handle: { close(): void };
  pending: Set<string>;
  timer: { cancel(): void } | null;
  quietUntil: number;
  /** A run was seen (or started by this monitor) whose end has not been observed yet. */
  sawRunning: boolean;
  debounceMs: number;
  glob: string;
}

export function createAutomationEventMonitor(options: AutomationEventMonitorOptions): AutomationEventMonitor {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? defaultTimer;
  const watchFolder = options.watchFolder ?? defaultWatchFolder;
  const loadReviewRules = options.loadReviewRules ?? createHostReviewRulesLoader();
  const log = options.log ?? (() => {});
  const fileWatches = new Map<string, FileWatchEntry>();
  const lastPolledAt = new Map<string, number>();
  const polling = new Set<string>();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  const pendingWork = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    pendingWork.add(work);
    return work.finally(() => pendingWork.delete(work));
  }
  const onFire = (fire: AutomationEventFire): Promise<boolean | void> =>
    disposed ? Promise.resolve(false) : track(options.onFire(fire));
  async function reportError(automationId: string, message: string | null, owner?: GitHubWebhookErrorOwner): Promise<void> {
    try {
      if (owner) await options.state.setEventError(automationId, message, owner);
      else await options.state.setEventError(automationId, message);
    } catch (error) {
      log("warn", `event trigger error could not be recorded automation=${automationId}: ${String(error)}`);
    }
  }

  const messageEvents = createAutomationMessageEventMonitor({
    state: options.state,
    onFire,
    now,
    reportError,
    log,
    ...(options.mailSource !== undefined ? { mailSource: options.mailSource } : {}),
  });

  const linearLabels = createAutomationLinearLabelMonitor({
    ...(options.readLinearIssues ? { readIssues: options.readLinearIssues } : {}),
    state: options.state,
    onFire,
    reportError: (automationId, message) => reportError(automationId, message),
    now,
    log,
  });

  const { webhook, mcpEvents, githubWebhook } = createEventEndpoints({
    ...(options.readWebhookPort ? { readPort: options.readWebhookPort } : {}),
    ...(options.githubWebhook ? { githubWebhook: options.githubWebhook } : {}),
    start: options.startWebhookServer ?? startAutomationWebhookServer,
    onFire,
    setEventState: (automationId, state) => options.state.setEventState(automationId, state),
    reportError,
    now,
    log,
    ...(options.createMcpEventsClient ? { createMcpEventsClient: options.createMcpEventsClient } : {}),
  });

  async function fire(entry: FileWatchEntry): Promise<void> {
    entry.timer = null;
    const paths = [...entry.pending].sort();
    entry.pending.clear();
    if (disposed || paths.length === 0) return;
    if (await options.state.isRunning(entry.automation.automationId)) {
      entry.quietUntil = now() + entry.debounceMs;
      log("info", `file change dropped while the run is active automation=${entry.automation.automationId}`);
      return;
    }
    await onFire({
      automation: entry.automation,
      trigger: "file-changed",
      context: `Triggered by: files changed (${describeChangedPaths(paths)}).`,
      summary: `Files changed: ${describeChangedPaths(paths)}`,
    });
    // The run it starts must not start itself again (specs/automation-triggers.md "No self-trigger").
    entry.quietUntil = now() + entry.debounceMs;
    entry.sawRunning = true;
  }

  function onFileChange(entry: FileWatchEntry, rawPath: string | null): void {
    if (disposed || !rawPath) return;
    const root = entry.automation.workspacePath;
    const relativePath = (rawPath.startsWith(root) ? relative(root, rawPath) : rawPath).split(sep).join("/");
    if (!matchesFileChangedTrigger(relativePath, entry.glob)) return;
    void options.state
      .isRunning(entry.automation.automationId)
      .then((running) => {
        if (disposed) return;
        const at = now();
        if (running) {
          entry.sawRunning = true;
          entry.quietUntil = at + entry.debounceMs;
          return;
        }
        if (entry.sawRunning) {
          // First sign that the run settled: the quiet period starts now.
          entry.sawRunning = false;
          entry.quietUntil = at + entry.debounceMs;
          return;
        }
        if (at < entry.quietUntil) return;
        entry.pending.add(relativePath);
        entry.timer?.cancel();
        entry.timer = setTimer(() => {
          void track(fire(entry)).catch((error: unknown) =>
            log("warn", `file-changed trigger failed automation=${entry.automation.automationId}: ${String(error)}`),
          );
        }, entry.debounceMs);
      })
      .catch((error: unknown) => log("warn", `file-changed running check failed: ${String(error)}`));
  }

  function closeFileWatch(automationId: string): void {
    const entry = fileWatches.get(automationId);
    if (!entry) return;
    entry.timer?.cancel();
    entry.handle.close();
    fileWatches.delete(automationId);
  }

  function syncFileWatch(item: AutomationEventEntry): void {
    const trigger = item.automation.eventTrigger;
    if (trigger?.kind !== "file-changed") return;
    const key = `${item.automation.workspacePath}\u0000${trigger.glob}\u0000${trigger.debounceSeconds}`;
    const existing = fileWatches.get(item.automation.automationId);
    if (existing?.key === key) {
      existing.automation = item.automation;
      if (item.running) {
        existing.sawRunning = true;
        existing.quietUntil = now() + existing.debounceMs;
      } else if (existing.sawRunning) {
        existing.sawRunning = false;
        existing.quietUntil = Math.max(existing.quietUntil, now() + existing.debounceMs);
      }
      return;
    }
    closeFileWatch(item.automation.automationId);
    const entry: FileWatchEntry = {
      key,
      automation: item.automation,
      handle: { close() {} },
      pending: new Set(),
      timer: null,
      quietUntil: item.running ? now() + trigger.debounceSeconds * 1000 : 0,
      sawRunning: item.running,
      debounceMs: trigger.debounceSeconds * 1000,
      glob: trigger.glob,
    };
    try {
      entry.handle = watchFolder(
        item.automation.workspacePath,
        (path) => onFileChange(entry, path),
        (error) => {
          void reportError(item.automation.automationId, `Could not watch the project folder: ${error.message}`);
          // Keep the entry (with its key) so the next tick does not recreate the watcher and clear
          // the error: a failed watcher is retried only when the automation is edited or resumed, or
          // the scheduler restarts (specs/automation-triggers.md).
          entry.timer?.cancel();
          entry.timer = null;
          entry.pending.clear();
          const failed = entry.handle;
          entry.handle = { close() {} };
          failed.close();
        },
      );
      fileWatches.set(item.automation.automationId, entry);
      void reportError(item.automation.automationId, null);
    } catch (error) {
      // Retried when the automation changes or the scheduler restarts, not on every tick.
      fileWatches.set(item.automation.automationId, entry);
      void reportError(
        item.automation.automationId,
        `Could not watch the project folder: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function syncEntries(entries: readonly AutomationEventEntry[]): Promise<void> {
    if (disposed) return;
    const fileIds = new Set<string>();
    const githubIds = new Set<string>();
    for (const item of entries) {
      const kind = item.automation.eventTrigger?.kind;
      if (kind === "file-changed") {
        fileIds.add(item.automation.automationId);
        syncFileWatch(item);
      } else if (kind && kind !== "webhook" && kind !== "github-pull-request-webhook" && kind !== "mcp-event" && kind !== "mail-message" && kind !== "slack-channel-message" && kind !== "linear-label") {
        githubIds.add(item.automation.automationId);
      }
    }
    for (const automationId of Array.from(fileWatches.keys())) {
      if (!fileIds.has(automationId)) closeFileWatch(automationId);
    }
    for (const automationId of Array.from(lastPolledAt.keys())) {
      if (!githubIds.has(automationId)) lastPolledAt.delete(automationId);
    }
    const intakeEntries = await entriesAllowedOnIntake(entries, options.webhookIntakeAllowed ?? administratorAllowsWebhookIntake, (id, message) => void reportError(id, message));
    await githubWebhook.sync(intakeEntries);
    if (disposed) return;
    await webhook.sync(intakeEntries);
    if (disposed) return;
    const port = await webhook.listeningPort();
    if (disposed) return;
    await mcpEvents.sync(intakeEntries, port);
    if (disposed) return;
    await messageEvents.sync(entries);
    if (disposed) return;
    await linearLabels.sync(entries);
    if (disposed || githubIds.size === 0) return;
    const needsSharedInterval = entries.some((item) => {
      const kind = item.automation.eventTrigger?.kind;
      return kind === "github-checks-failed" || kind === "review-submitted";
    });
    const sharedIntervalMs = needsSharedInterval ? (await options.readPollIntervalSeconds()) * 1000 : 0;
    for (const item of entries) {
      if (disposed) return;
      const trigger = item.automation.eventTrigger;
      const kind = trigger?.kind;
      if (!trigger || kind === "file-changed" || kind === "webhook" || kind === "github-pull-request-webhook" || kind === "mcp-event" || kind === "mail-message" || kind === "slack-channel-message" || kind === "linear-label") continue;
      // Comment, pull request and watcher triggers run at their own interval (specs/automation-triggers.md).
      const intervalMs =
        trigger.kind === "comment-command" || trigger.kind === "pull-request-opened"
          ? trigger.pollSeconds * 1000
          : trigger.kind === "script-watcher"
            ? trigger.intervalSeconds * 1000
            : sharedIntervalMs;
      const id = item.automation.automationId;
      const last = lastPolledAt.get(id);
      if (polling.has(id) || (last !== undefined && now() - last < intervalMs)) continue;
      if (trigger.kind === "comment-command" && !options.comments) continue;
      if (trigger.kind === "pull-request-opened" && !options.github.listPullRequests) continue;
      lastPolledAt.set(id, now());
      polling.add(id);
      try {
        const handled = await pollOwnIntervalTrigger(item, trigger, {
          ...(options.comments ? { comments: options.comments } : {}),
          ...(options.github.listPullRequests ? { listPullRequests: options.github.listPullRequests } : {}),
          ...(options.watcherEnv ? { watcherEnv: options.watcherEnv } : {}),
          ...(options.watcherSandbox ? { watcherSandbox: options.watcherSandbox } : {}),
          loadReviewRules,
          now,
          setEventState: (state) => options.state.setEventState(id, state),
          reportError: (message) => reportError(id, message),
          fire: async (fire) =>
            (await onFire({ automation: item.automation, trigger: trigger.kind, ...fire })) !== false,
        });
        if (handled) continue;
        await pollAutomationGitHubTrigger(item, kind as "github-checks-failed" | "review-submitted", {
          github: options.github,
          setEventState: options.state.setEventState.bind(options.state),
          reportError,
          onFire,
          now,
        });
      } catch (error) {
        log("warn", `event trigger poll failed automation=${id}: ${String(error)}`);
      } finally {
        polling.delete(id);
      }
    }
  }
  return {
    sync: (entries) => track(syncEntries(entries)),
    handleSlackChannelMessage: (event) => disposed ? Promise.resolve() : track(messageEvents.handleSlackChannelMessage(event)),
    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      mcpEvents.stopAccepting();
      githubWebhook.close();
      webhook.close();
      messageEvents.dispose();
      linearLabels.dispose();
      for (const automationId of Array.from(fileWatches.keys())) closeFileWatch(automationId);
      lastPolledAt.clear();
      disposePromise = (async () => {
        await Promise.allSettled(pendingWork);
        // A listener or subscription already opening when disposal began must also be closed.
        webhook.close();
        await mcpEvents.close();
      })();
      return disposePromise;
    },
  };
}
