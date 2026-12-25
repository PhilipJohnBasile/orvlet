// Triggers that poll at their own interval (specs/automation-triggers.md): comments, pull requests
// and watcher scripts. Called by the event monitor, which owns spacing and single-flight polling.
import type {
  GitHubListPullRequestsRequest,
  GitHubPullRequest,
  GitHubResult,
  OrvletAutomation,
  OrvletAutomationEventState,
  OrvletAutomationEventTrigger,
} from "@orvlet/shared";
import type { AutomationCommentSource } from "#src/session/automationCommentSource.js";
import { pollCommentCommand } from "#src/session/automationCommentTrigger.js";
import { pollPullRequestOpened } from "#src/session/automationPullRequestTrigger.js";
import { pollScriptWatcher } from "#src/session/automationScriptWatcher.js";
import type { LoadReviewRules } from "#src/session/automationReviewRules.js";
import type { CheckSandboxProvider } from "#src/git/verifyCommand.js";

export interface OwnIntervalTriggerDeps {
  comments?: AutomationCommentSource;
  listPullRequests?: (request: GitHubListPullRequestsRequest) => Promise<GitHubResult<GitHubPullRequest[]>>;
  watcherEnv?: () => NodeJS.ProcessEnv;
  watcherSandbox?: CheckSandboxProvider;
  now: () => number;
  setEventState: (state: OrvletAutomationEventState) => Promise<void>;
  reportError: (message: string | null) => Promise<void>;
  fire: (fire: { context: string; summary: string }) => Promise<boolean>;
  loadReviewRules?: LoadReviewRules;
}

/** Runs one poll when `trigger` is one of these kinds; false for any other kind. */
export async function pollOwnIntervalTrigger(
  item: { automation: OrvletAutomation; eventState: OrvletAutomationEventState },
  trigger: OrvletAutomationEventTrigger,
  deps: OwnIntervalTriggerDeps,
): Promise<boolean> {
  const common = { now: deps.now, setEventState: deps.setEventState, reportError: deps.reportError, fire: deps.fire };
  if (trigger.kind === "pull-request-opened") {
    if (deps.listPullRequests) {
      await pollPullRequestOpened(item.automation, trigger, item.eventState, {
        ...common,
        listPullRequests: deps.listPullRequests,
        ...(deps.loadReviewRules ? { loadReviewRules: deps.loadReviewRules } : {}),
      });
    }
    return true;
  }
  if (trigger.kind === "script-watcher") {
    await pollScriptWatcher(item.automation, trigger, item.eventState, {
      ...common,
      ...(deps.watcherEnv ? { env: deps.watcherEnv } : {}),
      ...(deps.watcherSandbox ? { sandbox: deps.watcherSandbox } : {}),
    });
    return true;
  }
  if (trigger.kind === "comment-command") {
    if (deps.comments) await pollCommentCommand(item.automation, trigger, item.eventState, { ...common, source: deps.comments });
    return true;
  }
  return false;
}
