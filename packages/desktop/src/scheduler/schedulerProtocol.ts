// Control message protocol for scheduler(utilityProcess) ↔ main. Both ends are Electron sides and use parentPort.postMessage.
// and differs from host↔main's CronRun/CronRunResult (see @orvlet/shared channels + validation):
// This layer is the private channel between main and the "permanent cron scheduler" process; after receiving a request, main translates CronRun and forwards it to host.
import type { AutomationSlackChannelMessageEvent } from "@orvlet/shared/automation-message-event-trigger";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import type { AutomationWebhookSecretRequest, AutomationWebhookSecretResult } from "@orvlet/shared/automation-github-webhook";
import type { AutomationLinearIssuesRequest, AutomationLinearIssuesResult } from "@orvlet/shared/automation-linear-trigger";

/** scheduler → main */
export type SchedulerToMainMessage =
  | AutomationWebhookSecretRequest
  | AutomationLinearIssuesRequest
  | {
      type: "cron-dispatch-request";
      automationId: string;
      runId: string;
      prompt: string;
      /** Title for a new task (event-triggered runs); absent lets the task title itself. */
      title?: string;
      targetTaskId?: string;
      modelSelection?: ModelSelection;
      mode?: string;
      workspacePath: string;
      workspaceIdentity?: string;
    }
  | {
      type: "scheduler-log";
      level: "info" | "warn" | "error";
      message: string;
    }
  | {
      // A run-once catch-up run was dispatched (specs/scheduled-tasks.md, "Catch-up notification").
      type: "scheduler-catch-up-started";
      automationId: string;
      title: string;
      scheduledAt: number;
    }
  | {
      // Upcoming runs of enabled automations in the next 48 h, when they change (specs/scheduled-tasks.md, "Waking the Mac").
      type: "scheduler-upcoming-runs";
      runs: number[];
    };

/** main → scheduler */
export type MainToSchedulerMessage =
  | AutomationWebhookSecretResult
  | AutomationLinearIssuesResult
  | {
      type: "cron-dispatch-result";
      runId: string;
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      /** missed: the run's remote Host is not connected (specs/scheduled-tasks.md). */
      failureKind?: "transient" | "permanent" | "missed" | "deferred" | "uncertain";
      /** deferred: when to try again (specs/dots.md). */
      retryAt?: number;
    }
  | {
      // main notifies scheduler to shut down gracefully before exit (release registrations, close).
      type: "scheduler-dispose";
    }
  | {
      // Manual run is submitted and immediately launches a tick; automationId is only used for log correlation.
      type: "scheduler-wake";
      automationId: string;
    }
  | {
      /** Read-only channel post from Main's already-authorized Slack Socket Mode connection. */
      type: "scheduler-slack-channel-message";
      event: AutomationSlackChannelMessageEvent;
    };
