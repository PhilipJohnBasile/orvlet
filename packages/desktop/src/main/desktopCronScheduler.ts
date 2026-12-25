// Process manager for the desktop main-process cron scheduler.
// Responsibility: start/stop the persistent scheduler process; forward scheduler requests to the local host (converted to CronRun);
// The host returns the resulting CronRunResult to the scheduler for settlement. The scheduler only touches tasks-index; createTask is implemented in the host.
import { utilityProcess as electronUtilityProcess } from "electron";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { APPLE_DATA_HELPER_PATH_ENV, HostMessageTypes, type AutomationSlackChannelMessageEvent } from "@orvlet/shared";
import { appleDataHelperCandidatePath } from "./appleData/appleDataMain.js";
import { buildHostProcessEnv, schedulerModulePath } from "./desktopRuntimeEnv.js";
import { createAutomationLinearIssuesRelay, createAutomationWebhookSecretRelay } from "./automationWebhookSecretRelay.js";
import type { AutomationLinearIssuesResult, AutomationWebhookSecretResult } from "@orvlet/shared";
import type {
  MainToSchedulerMessage,
  SchedulerToMainMessage,
} from "../scheduler/schedulerProtocol.js";

export interface CronRunResultPayload {
  runId: string;
  ok: boolean;
  taskId?: string;
  sessionId?: string;
  error?: string;
  failureKind?: "transient" | "permanent" | "missed" | "deferred" | "uncertain";
  /** deferred: when to try again (specs/dots.md). */
  retryAt?: number;
}

interface CronSchedulerDeps {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  /** Chooses one available local host to run the sent workspace; returns null when the host is unavailable (the scheduler avoids it by rechecking). */
  resolveDispatchHost: () => ElectronUtilityProcess | null;
  /** Local signals of whether the user is working, attached to each dispatch (specs/dots.md). */
  readUserActivity?: () => import("@orvlet/shared").IdleTaskSignals;
  /** The upcoming scheduled runs changed (specs/scheduled-tasks.md, "Waking the Mac"). */
  onUpcomingRuns?: (runs: number[]) => void;
  /** A run-once catch-up run was dispatched (specs/scheduled-tasks.md, "Catch-up notification"). */
  onCatchUpStarted?: (run: { automationId: string; title: string; scheduledAt: number }) => void;
}

export interface CronSchedulerHandle {
  /** Receives the result returned by the host when it is sent, and passes it to the scheduler for settlement. */
  handleCronRunResult: (result: CronRunResultPayload) => void;
  handleWebhookSecretResult: (host: ElectronUtilityProcess, result: AutomationWebhookSecretResult) => void;
  /** The local Host's answer to a Linear label trigger's issue read (specs/linear-issue-tasks.md). */
  handleLinearIssuesResult: (host: ElectronUtilityProcess, result: AutomationLinearIssuesResult) => void;
  /** Wake the scheduler immediately after a manual run stops, without waiting for the next query. */
  wake: (automationId: string) => void;
  /** Forward an already-authorized Slack channel post to the scheduler's event monitor. */
  notifySlackChannelMessage: (event: AutomationSlackChannelMessageEvent) => void;
  /** Finish the app's exit scheduler (notification), release resources, and remove the kill handlers. */
  dispose: () => Promise<void>;
}

const DISPOSE_FORCE_KILL_MS = 1_500;

export function spawnCronScheduler(deps: CronSchedulerDeps): CronSchedulerHandle {
  const appleDataHelperPath = appleDataHelperCandidatePath();
  const child = electronUtilityProcess.fork(schedulerModulePath, [], {
    serviceName: "orvlet-cron-scheduler",
    execArgv: ["--no-warnings"],
    env: {
      ...buildHostProcessEnv(),
      ...(appleDataHelperPath ? { [APPLE_DATA_HELPER_PATH_ENV]: appleDataHelperPath } : {}),
      ORVLET_PROCESS_LABEL: "scheduler",
    },
  });

  deps.logger.info(`[cron-scheduler] forked scheduler process pid=${child.pid}`);
  let isDisposing = false;
  let disposePromise: Promise<void> | null = null;

  const postToScheduler = (message: MainToSchedulerMessage): void => {
    try {
      child.postMessage(message);
    } catch (error) {
      deps.logger.warn("[cron-scheduler] postMessage to scheduler failed:", error);
    }
  };

  const webhookSecretRelay = createAutomationWebhookSecretRelay({
    resolveHost: deps.resolveDispatchHost,
    forward: (host, message) => host.postMessage(message),
    reply: postToScheduler,
  });
  const linearIssuesRelay = createAutomationLinearIssuesRelay({
    resolveHost: deps.resolveDispatchHost,
    forward: (host, message) => host.postMessage(message),
    reply: postToScheduler,
  });

  child.on("message", (raw: unknown) => {
    const msg = raw as SchedulerToMainMessage;
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "automation-webhook-secret-request") { webhookSecretRelay.request(raw); return; }
    if (msg.type === "automation-linear-issues-request") { linearIssuesRelay.request(raw); return; }
    if (msg.type === "scheduler-log") {
      const level = msg.level === "warn" ? "warn" : msg.level === "error" ? "error" : "info";
      deps.logger[level](`[cron-scheduler] ${msg.message}`);
      return;
    }

    if (msg.type === "scheduler-upcoming-runs") {
      const runs = Array.isArray(msg.runs) ? msg.runs.filter((run) => typeof run === "number" && Number.isFinite(run)).slice(0, 48) : [];
      deps.onUpcomingRuns?.(runs);
      return;
    }

    if (msg.type === "scheduler-catch-up-started") {
      if (typeof msg.automationId !== "string" || typeof msg.scheduledAt !== "number" || !Number.isFinite(msg.scheduledAt)) return;
      deps.onCatchUpStarted?.({
        automationId: msg.automationId,
        title: typeof msg.title === "string" ? msg.title : "",
        scheduledAt: msg.scheduledAt,
      });
      return;
    }

    if (msg.type === "cron-dispatch-request") {
      if (isDisposing) {
        // App When to leave Cron and Host Parallel receipt; entering disposing After that, the new mission will be taken
        // Send to the closed Host. Clearly refuse to send, avoid additional increase to keep sequence 1.5 Seconds withdraw from delay.
        postToScheduler({
          type: "cron-dispatch-result",
          runId: msg.runId,
          ok: false,
          failureKind: "transient",
          error: "app is shutting down",
        });
        return;
      }
      const host = deps.resolveDispatchHost();
      if (!host) {
        // There is no local delivery host (No window/Not ready: according to transient and reversed, scheduler Repeat after escaping.
        postToScheduler({
          type: "cron-dispatch-result",
          runId: msg.runId,
          ok: false,
          failureKind: "transient",
          error: "no local host available",
        });
        return;
      }
      try {
        host.postMessage({
          type: HostMessageTypes.CronRun,
          automationId: msg.automationId,
          runId: msg.runId,
          prompt: msg.prompt,
          ...(msg.title ? { title: msg.title } : {}),
          targetTaskId: msg.targetTaskId,
          modelSelection: msg.modelSelection,
          mode: msg.mode,
          workspacePath: msg.workspacePath,
          workspaceIdentity: msg.workspaceIdentity,
          ...(deps.readUserActivity ? { userActivity: deps.readUserActivity() } : {}),
        });
      } catch (error) {
        deps.logger.warn("[cron-scheduler] forward CronRun to host failed:", error);
        postToScheduler({
          type: "cron-dispatch-result",
          runId: msg.runId,
          ok: false,
          failureKind: "transient",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

  });

  child.on("exit", (code) => {
    webhookSecretRelay.dispose();
    linearIssuesRelay.dispose();
    deps.logger.info(`[cron-scheduler] scheduler process exited code=${code}`);
  });

  return {
    handleWebhookSecretResult(host, result) { webhookSecretRelay.handle(host, result); },
    handleLinearIssuesResult(host, result) { linearIssuesRelay.handle(host, result); },
    handleCronRunResult(result) {
      postToScheduler({ type: "cron-dispatch-result", ...result });
    },
    wake(automationId) {
      if (isDisposing) return;
      postToScheduler({ type: "scheduler-wake", automationId });
    },
    notifySlackChannelMessage(event) {
      if (isDisposing) return;
      postToScheduler({ type: "scheduler-slack-channel-message", event });
    },
    dispose() {
      if (disposePromise) return disposePromise;
      isDisposing = true;
      webhookSecretRelay.dispose();
      linearIssuesRelay.dispose();
      postToScheduler({ type: "scheduler-dispose" });
      disposePromise = new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // to ignore.
          }
          done();
        }, DISPOSE_FORCE_KILL_MS);
        child.once("exit", done);
      });
      return disposePromise;
    },
  };
}
