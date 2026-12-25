// The cron scheduler process's narrow entry (specs/scheduled-tasks.md, "When the scheduler process
// starts"): only what packages/desktop/src/scheduler uses, so its bundle does not carry the whole
// `@orvlet/services/node` barrel.
export { AutomationRepo } from "./session/automationRepo.js";
export { computeAutomationNextRunAt, isOneShotAutomation } from "./session/automationCron.js";
export {
  automationEventTaskTitle,
  createAutomationEventMonitor,
  type AutomationEventFire,
  type AutomationEventMonitor,
} from "./session/automationEventMonitor.js";
export { createCliCommentSource } from "./session/automationCommentSource.js";
export { COMMENT_COMMAND_TASK_MODE } from "./session/automationEventTriggerRules.js";
export { decideMissedAutomationRun } from "./session/automationCatchUp.js";
export { decideOverlapSkip, type OverlapSkip } from "./session/automationOverlap.js";
export { resolveAutomationRunPrompt } from "./session/automationSkillFile.js";
export { createGitHubService } from "./git/githubService.js";
export { createPullRequestWatchStore } from "./pull-request-watch/pullRequestWatchStore.js";
