import { scheduledInputHandlers } from "./scheduled-input.js";
import { externalAgentOptionsHandlers } from "./external-agent-options.js";
import { turnBriefHandlers } from "./turn-briefs.js";
import { repairReceiptHandlers } from "./repair-receipts.js";
// Originally, handler registration was spread out (one line per group).
// The group document name = the command group: session-flow / queue / session-mgmt /
// goal-compact / model-config / interaction-background / fork-edit-retry.
import { forkEditRetryHandlers } from "./fork-edit-retry.js";
import { fileRewindHandlers } from "./file-rewind.js";
import { checkpointRestoreHandlers } from "./checkpoint-restore.js";
import { goalCompactHandlers } from "./goal-compact.js";
import { interactionBackgroundHandlers } from "./interaction-background.js";
import { modelConfigHandlers } from "./model-config.js";
import { queueHandlers } from "./queue.js";
import { sessionFlowHandlers } from "./session-flow.js";
import { sessionMgmtHandlers } from "./session-mgmt.js";
import { selectionSideSessionHandlers } from "./selection-side-session.js";
import { assistantFeedbackHandlers } from "./assistant-feedback.js";
import { assistantEditHandlers } from "./assistant-edit.js";
import { interruptedTurnHandlers } from "./interrupted-turn.js";
import { advisorModelHandlers } from "./advisor-model.js";
import { taskBudgetHandlers } from "./task-budget.js";
import { taskRoutingHandlers } from "./task-routing.js";
import { taskMemoryHandlers } from "./task-memory.js";
import { subagentDelegationHandlers } from "./subagent-delegation.js";
import { agentProfileRefreshHandlers } from "./agent-profile-refresh.js";
import { taskFastModeHandlers } from "./task-fast-mode.js";
import { memoryChangeHandlers } from "./memory-change.js";
import { subagentMessageHandlers } from "./subagent-message.js";
import { deniedActionRetryHandlers } from "./denied-action-retry.js";

export const NATIVE_HANDLERS = {
  ...scheduledInputHandlers,
  ...externalAgentOptionsHandlers,
  ...repairReceiptHandlers,
  ...turnBriefHandlers,
  ...sessionFlowHandlers,
  ...queueHandlers,
  ...sessionMgmtHandlers,
  ...selectionSideSessionHandlers,
  ...goalCompactHandlers,
  ...modelConfigHandlers,
  ...interactionBackgroundHandlers,
  ...forkEditRetryHandlers,
  ...fileRewindHandlers,
  ...checkpointRestoreHandlers,
  ...assistantFeedbackHandlers,
  ...assistantEditHandlers,
  ...interruptedTurnHandlers,
  ...advisorModelHandlers,
  ...taskRoutingHandlers,
  ...taskBudgetHandlers,
  ...taskMemoryHandlers,
  ...subagentDelegationHandlers,
  ...agentProfileRefreshHandlers,
  ...taskFastModeHandlers,
  ...memoryChangeHandlers,
  ...subagentMessageHandlers,
  ...deniedActionRetryHandlers,
} as const;
