// Host side of the agent's automation requests (specs/scheduled-tasks.md): the CronCreate,
// CronList, CronUpdate and CronDelete tools reach the Host through these Orvlet Protocol methods,
// and the Host's AutomationService (the single owner of stored automations) applies them to the
// workspace of the agent process that asked. Extracted from orvletAgentService.wireClient so the
// same handler can be exercised end to end.
import {
  agentVisibleAutomationEventTrigger,
  orvletAutomationCheckTaskBindingParamsSchema,
  orvletAutomationCreateParamsSchema,
  orvletAutomationDeleteParamsSchema,
  orvletAutomationListParamsSchema,
  orvletAutomationUpdateParamsSchema,
  orvletProtocolMethods,
  type OrvletAutomation,
  type OrvletProtocolRequest,
} from "@orvlet/shared";
import type { AutomationService } from "#src/session/automationService.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import {
  toSupportedAutomationList,
  withSupportedAutomationFields,
  type AutomationProtocolFieldSupport,
} from "./automationProtocolCompatibility.js";
import type { OrvletAgentWorkspaceTarget } from "./orvletAgent.js";
import type { OrvletProtocolClient } from "./orvletProtocolClient.js";

export interface AutomationProtocolRequestDeps {
  client: Pick<OrvletProtocolClient, "respond" | "respondError" | "request">;
  workspace: OrvletAgentWorkspaceTarget;
  automationService: AutomationService;
  taskIndexRepo: Pick<TaskIndexRepo, "getTaskMeta" | "syncTaskMeta">;
  resolveFieldSupport: (
    client: Pick<OrvletProtocolClient, "request">,
  ) => Promise<AutomationProtocolFieldSupport>;
}

const AUTOMATION_METHODS: ReadonlySet<string> = new Set([
  orvletProtocolMethods.automationCreate,
  orvletProtocolMethods.automationList,
  orvletProtocolMethods.automationCheckTaskBinding,
  orvletProtocolMethods.automationUpdate,
  orvletProtocolMethods.automationDelete,
]);

export function isAutomationProtocolRequest(request: Pick<OrvletProtocolRequest, "method">): boolean {
  return AUTOMATION_METHODS.has(request.method);
}

export function toProtocolAutomation(
  automation: OrvletAutomation,
  support: AutomationProtocolFieldSupport,
) {
  return withSupportedAutomationFields({
    automationId: automation.automationId,
    title: automation.title,
    cronExpr: automation.cronExpr,
    prompt: automation.prompt,
    modelSelection: automation.modelSelection,
    mode: automation.mode,
    targetTaskId: automation.targetTaskId,
    enabled: automation.enabled,
    lifecycleStatus: automation.lifecycleStatus,
    nextRunAt: automation.nextRunAt,
    lastRunAt: automation.lastRunAt,
    runCount: automation.runCount,
    recurring: automation.recurring,
    maxRuns: automation.maxRuns,
    // Pass scheduleRule to session cards to display intervals not representable by standard cron expressions
    // (e.g. every 50 hours, every 40 days) rather than falling back to an imprecise cronExpr representation.
    scheduleRule: automation.scheduleRule,
    // Per-run budget read by the runtime (specs/model-cost-and-budgets.md "Automation budget").
    ...(automation.budget ? { budget: automation.budget } : {}),
    ...(automation.eventTrigger ? { eventTrigger: agentVisibleAutomationEventTrigger(automation.eventTrigger) } : {}),
  }, support);
}

/**
 * Answers one automation request from the agent. Returns a promise that settles once the response
 * was sent (the caller does not await it on the transport path); invalid params answer -32602 and
 * service failures -32603 with the service's message.
 */
export async function handleAutomationProtocolRequest(
  request: OrvletProtocolRequest,
  deps: AutomationProtocolRequestDeps,
): Promise<void> {
  const { client, workspace, automationService } = deps;
  const fail = (error: unknown) =>
    client.respondError(request.id, {
      code: -32603,
      message: error instanceof Error ? error.message : String(error),
    });
  const invalid = (message: string, data: unknown) =>
    client.respondError(request.id, { code: -32602, message, data });

  if (request.method === orvletProtocolMethods.automationCreate) {
    const parsed = orvletAutomationCreateParamsSchema.safeParse(request.params);
    if (!parsed.success) return invalid("Invalid automation create params", parsed.error.flatten());
    try {
      const automation = await automationService.create({
        title: parsed.data.title ?? "",
        cronExpr: parsed.data.cronExpr,
        relativeDelayMinutes: parsed.data.relativeDelayMinutes,
        // Session SideSpacing carrier (intervalUnit+interval)Transmitted to service Become an authority scheduleRule.
        intervalUnit: parsed.data.intervalUnit,
        interval: parsed.data.interval,
        prompt: parsed.data.prompt,
        modelSelection: parsed.data.modelSelection,
        mode: parsed.data.mode,
        targetTaskId: parsed.data.targetTaskId,
        workspacePath: workspace.workspacePath,
        workspaceIdentity: workspace.workspaceIdentity,
        recurring: parsed.data.recurring ?? true,
        maxRuns: parsed.data.maxRuns,
      });
      if (automation.targetTaskId) {
        const taskMeta = await deps.taskIndexRepo
          .getTaskMeta({
            workspacePath: automation.workspacePath,
            workspaceIdentity: automation.workspaceIdentity,
            taskId: automation.targetTaskId,
          })
          .catch(() => null);
        if (taskMeta) {
          await deps.taskIndexRepo.syncTaskMeta({
            meta: {
              ...taskMeta,
              // Created in session automation Repeat the present session; Signed in the label V4 The side bar is displayed.
              cronAutomationId: automation.automationId,
              updatedAt: Math.max(taskMeta.updatedAt, Date.now()),
            },
          });
        }
      }
      await client.respond(request.id, {
        automation: toProtocolAutomation(automation, await deps.resolveFieldSupport(client)),
      });
    } catch (error) {
      await fail(error);
    }
    return;
  }

  if (request.method === orvletProtocolMethods.automationList) {
    const parsed = orvletAutomationListParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) return invalid("Invalid automation list params", parsed.error.flatten());
    try {
      const automations = await automationService.list(workspace);
      const support = await deps.resolveFieldSupport(client);
      await client.respond(request.id, {
        // Fails instead of silently dropping budgets for an agent whose capabilities are
        // unconfirmed (specs/model-cost-and-budgets.md "Automation budget").
        automations: toSupportedAutomationList(automations, support).map((automation) =>
          toProtocolAutomation(automation, support),
        ),
      });
    } catch (error) {
      await fail(error);
    }
    return;
  }

  if (request.method === orvletProtocolMethods.automationCheckTaskBinding) {
    const parsed = orvletAutomationCheckTaskBindingParamsSchema.safeParse(request.params);
    if (!parsed.success) return invalid("Invalid automation task binding params", parsed.error.flatten());
    try {
      const bound = await automationService.hasTaskBinding({
        workspacePath: workspace.workspacePath,
        workspaceIdentity: workspace.workspaceIdentity,
        targetTaskId: parsed.data.targetTaskId,
      });
      await client.respond(request.id, { bound });
    } catch (error) {
      await fail(error);
    }
    return;
  }

  if (request.method === orvletProtocolMethods.automationUpdate) {
    const parsed = orvletAutomationUpdateParamsSchema.safeParse(request.params);
    if (!parsed.success) return invalid("Invalid automation update params", parsed.error.flatten());
    try {
      const automation = await automationService.update(
        parsed.data.automationId,
        {
          title: parsed.data.title,
          cronExpr: parsed.data.cronExpr,
          prompt: parsed.data.prompt,
          recurring: parsed.data.recurring,
          maxRuns: parsed.data.maxRuns,
          // Session SideSpacing carrier (intervalUnit+interval)Transmitted to service Become an authority scheduleRule.
          intervalUnit: parsed.data.intervalUnit,
          interval: parsed.data.interval,
        },
        workspace,
      );
      if (!automation) {
        throw new Error("Scheduled task not found in the current workspace.");
      }
      await client.respond(request.id, {
        automation: toProtocolAutomation(automation, await deps.resolveFieldSupport(client)),
      });
    } catch (error) {
      await fail(error);
    }
    return;
  }

  if (request.method === orvletProtocolMethods.automationDelete) {
    const parsed = orvletAutomationDeleteParamsSchema.safeParse(request.params);
    if (!parsed.success) return invalid("Invalid automation delete params", parsed.error.flatten());
    try {
      const deleted = await automationService.delete(parsed.data.automationId, workspace);
      await client.respond(request.id, { deleted });
    } catch (error) {
      await fail(error);
    }
  }
}
