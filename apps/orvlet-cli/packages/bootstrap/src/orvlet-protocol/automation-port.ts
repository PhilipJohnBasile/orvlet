import {
  AutomationCreateLimitError,
  hasRelativeDelayMinutes,
  isAutomationCreateLimitError,
  type AutomationPort,
  type CronAutomation,
} from "@orvlet/contracts";
import {
  parseModelPickerValue,
  orvletAutomationCheckTaskBindingResultSchema,
  orvletAutomationCreateResultSchema,
  orvletAutomationDeleteResultSchema,
  orvletAutomationListResultSchema,
  orvletAutomationUpdateResultSchema,
  orvletProtocolMethods,
  type OrvletAutomationProtocol,
} from "@orvlet/shared";
import {
  ProtocolRequestError,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
} from "./server-types.js";

const AUTOMATION_CREATE_FROM_AUTOMATION_RUN_ERROR =
  "Cannot create a scheduled task while running a scheduled task.";

const AUTOMATION_CREATE_IN_BOUND_SESSION_ERROR =
  "Cannot create a scheduled task inside a session that already belongs to a scheduled task. " +
  "Ask the user to start a new chat to create another scheduled task.";

const AUTOMATION_CREATE_BOUND_SESSION_CHECK_ERROR =
  "Cannot verify whether this session belongs to a scheduled task. Try again later.";

export function createProtocolAutomationPort(
  context: OrvletProtocolAgentServerContext,
  // Affiliation session parser: automation-port is built per session, directly linked to the "service of itself" session.
  // record". Avoid relying on context.sessions lookup—V4/desktop sessions may not be registered in that legacy map by RY,
  // This would cause activeSession to fail in Fate and lose the Power/Thinking level (the model has createContext at the bottom to survive).
  resolveOwnSession?: () => OrvletProtocolSessionRecord | undefined,
): AutomationPort {
  return {
    async create(input, createContext) {
      // Membership session priority (this tool runs from the session; fall back to checking createContext.sessionId against the legacy map).
      const activeSession =
        resolveOwnSession?.() ??
        (createContext?.sessionId ? context.sessions.get(createContext.sessionId) : undefined);
      if (activeSession?.activeAutomationId?.trim()) {
        // The current turn has already been sent by automationId; continuing CronCreate will form a task chain.
        // This check occurs in automation-port, not in the Fate protocol automation/create.
        throw new Error(AUTOMATION_CREATE_FROM_AUTOMATION_RUN_ERROR);
      }
      // Desktop CLI interaction (the host adapter surrounding the toolDenylist injection); ordinary users in
      // When a session already assigned to a scheduled task keeps entering, CronCreate is registered and not yet filtered per turn; it will be overwritten.
      // All the guards before creating a scheduled task again. Here is the creation entry button; targetTaskId is unrelated to the entry route:
      // As long as the current session is already some kind of automation %1 tied to session= Time Task Session, refuse to create again; Normal Session
      // The first time it was created it was not attached yet, so it is normally released. The assignment check must use the special EXISTS; the protocol cannot read the full list, otherwise
      // Damage to the display field of any historical task will make the current session's errors "unconfirmable".
      const ownSessionId = createContext?.sessionId ?? activeSession?.app.sessionId;
      if (ownSessionId) {
        let bound: boolean;
        try {
          try {
            const result = await context.requestClient(
              orvletProtocolMethods.automationCheckTaskBinding,
              { targetTaskId: ownSessionId },
              orvletAutomationCheckTaskBindingResultSchema,
            );
            bound = result.bound;
          } catch (error) {
            if (!(error instanceof ProtocolRequestError && error.code === -32601)) {
              throw error;
            }
            // The protocol version remains 1. A new CLI connecting to an upgraded host that is still alive, or to a remote old Host at that time, has exclusive ownership
            // The method will return -32601. Only the "method does not exist" error proves that the capability is different, so fall back to the old-version list screening;
            // Database, transport, and protocol errors are still propagated to the outer layer fail-closed; they must not be mistaken for unconnected.
            const legacyResult = await context.requestClient(
              orvletProtocolMethods.automationList,
              {},
              orvletAutomationListResultSchema,
            );
            bound = legacyResult.automations.some(
              (automation) => automation.targetTaskId === ownSessionId,
            );
          }
        } catch (error) {
          context.logger?.warn("Failed to check bound automations before CronCreate", {
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "automation.create.bound_session_check.failed",
            sessionId: ownSessionId,
          });
          // The session query for attribution prevents CronCreate from returning across the authorized boundary; unknown cannot be equated with unlinked,
          // otherwise host / A short database failure will reopen the creation capability. A query must fail fail-closed.
          throw new Error(AUTOMATION_CREATE_BOUND_SESSION_CHECK_ERROR);
        }
        if (bound) {
          throw new Error(AUTOMATION_CREATE_IN_BOUND_SESSION_ERROR);
        }
      }
      // CronCreate The tool below only carries a part of the configuration, which leads to the loss of authority or thinking levels when cross-layer.
      // Agreement on the border sessionId Read active runtime, Make sure that the storage is the configuration that the user is currently seeing the tool trigger.
      const runtimeModelSelection =
        activeSession?.app.runtime.getSessionModelSelection() ??
        (() => {
          try {
            return createContext?.model ? parseModelPickerValue(createContext.model) : undefined;
          } catch {
            return undefined;
          }
        })();
      const runtimeMode = activeSession?.app.getMode();
      const hasIntervalCarrier = input.intervalUnit !== undefined && input.interval !== undefined;
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.automationCreate,
          {
            // Relative time is not exchanged by the model by absolute moment; compatibility protocols still require cronExpr, The service layer will cover the position value with real clock.
            // `!== null` The judgment will be ignored delayMinutes The ordinary cron The wrongly related branch,
            // forced recurring=false; The only way of the relative task is hasRelativeDelayMinutes (The obvious numbers).
            cronExpr: input.cron ?? "* * * * *",
            ...(hasRelativeDelayMinutes(input) ? { relativeDelayMinutes: input.delayMinutes } : {}),
            prompt: input.prompt,
            title: input.title,
            recurring: hasRelativeDelayMinutes(input)
              ? false
              : hasIntervalCarrier
                ? true
                : (input.recurring ?? true),
            // workspace Still by protocol server From the present session to inject.
            ...(runtimeModelSelection ? { modelSelection: runtimeModelSelection } : {}),
            ...(runtimeMode ? { mode: runtimeMode === "auto" ? "build" : runtimeMode } : {}),
            ...(createContext?.sessionId ? { targetTaskId: createContext.sessionId } : {}),
            ...(hasIntervalCarrier
              ? {
                  // New construction carrier No limitation of limitation; create No agreement maxRuns=null Cleaning the word.
                  intervalUnit: input.intervalUnit,
                  interval: input.interval,
                }
              : input.maxRuns !== undefined
                ? { maxRuns: input.maxRuns }
                : {}),
          },
          orvletAutomationCreateResultSchema,
        );
      } catch (error) {
        if (!isAutomationCreateLimitError(error)) throw error;
        // The agreement errors passed by normal Error Into the tool cycle, the model will consider the removal of the error as a suggestion
        // Can be performed the recovery steps, and then repeated CronList/CronDelete/CronCreate. errors in the stable area,
        // let core Can not depend on shared Currently closed in case of implementation turn The tools to restore the boundaries.
        throw new AutomationCreateLimitError(
          error instanceof Error ? error.message : String(error),
          error,
        );
      }
      const automation = toCronAutomation(result.automation);
      const title = automation.title.trim();
      if (activeSession && title.length > 0) {
        try {
          // within the meeting CronCreate It will be created in the first round of response automation, The first news was triggered
          // The session_title sidecar may be late and generate a title from the assistant's explanation, which can lead to a title like "I can't...".
          // CronCreate Set the current session title to after success automation Title, to stop generated The title cover.
          await activeSession.app.setCustomSessionTitle({
            title,
            traceContext: activeSession.traceContext,
          });
        } catch (error) {
          context.logger?.warn("Failed to freeze session title after CronCreate", {
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "automation.session_title_freeze.failed",
            sessionId: createContext?.sessionId,
          });
        }
      }
      return automation;
    },
    async update(input) {
      const hasIntervalCarrier = input.intervalUnit !== undefined && input.interval !== undefined;
      const result = await context.requestClient(
        orvletProtocolMethods.automationUpdate,
        {
          automationId: input.id,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.cron !== undefined ? { cronExpr: input.cron } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(hasIntervalCarrier
            ? {
                // Historical one-time task is only transmitted carrier will be retained recurring=false, After the first sending
                // being repository Signs completed. carrier Atoms must be switched to unlimited cycles at the protocol border.
                recurring: true,
                maxRuns: null,
                intervalUnit: input.intervalUnit,
                interval: input.interval,
              }
            : {
                ...(input.recurring !== undefined ? { recurring: input.recurring } : {}),
                ...(input.maxRuns !== undefined ? { maxRuns: input.maxRuns } : {}),
              }),
        },
        orvletAutomationUpdateResultSchema,
      );
      return toCronAutomation(result.automation);
    },
    async list() {
      const result = await context.requestClient(
        orvletProtocolMethods.automationList,
        {},
        orvletAutomationListResultSchema,
      );
      return result.automations.map(toCronAutomation);
    },
    async delete(input) {
      const result = await context.requestClient(
        orvletProtocolMethods.automationDelete,
        { automationId: input.id },
        orvletAutomationDeleteResultSchema,
      );
      return result.deleted;
    },
  };
}

function normalizeCronAutomationMode(
  mode: OrvletAutomationProtocol["mode"],
): CronAutomation["mode"] {
  switch (mode) {
    case undefined:
      return undefined;
    case "plan":
    case "edit":
    case "yolo":
    case "build":
      return mode;
    case "turbo":
      // Cron automations run unattended and support build/edit/plan/yolo; Turbo (the interactive
      // "never asks" level) normalizes down to Full access, the closest supported mode.
      return "yolo";
    case "auto":
    case "autoEdit":
      return "build";
    default: {
      const exhaustiveMode: never = mode;
      return exhaustiveMode;
    }
  }
}

function toCronAutomation(input: OrvletAutomationProtocol): CronAutomation {
  return {
    automationId: input.automationId,
    title: input.title,
    cronExpr: input.cronExpr,
    prompt: input.prompt,
    enabled: input.enabled,
    lifecycleStatus: input.lifecycleStatus,
    nextRunAt: input.nextRunAt,
    lastRunAt: input.lastRunAt,
    runCount: input.runCount,
    recurring: input.recurring,
    maxRuns: input.maxRuns,
    modelSelection: input.modelSelection,
    // Explained as existing session Reduction of authority, agreement later added mode The time is forced by the poor to check the synchronization processing.
    mode: normalizeCronAutomationMode(input.mode),
    // Transfer of authority scheduleRule; Session card must read to this field to be displayed cron Real intervals that cannot be expressed
    // (as each 50 Hours, every time 40 days), otherwise only through compatibility cronExpr It says, “Every hour 00 “That’s a mistake showing.
    scheduleRule: input.scheduleRule,
    ...(input.budget ? { budget: input.budget } : {}),
    ...(input.eventTrigger ? { eventTrigger: input.eventTrigger } : {}),
  };
}
