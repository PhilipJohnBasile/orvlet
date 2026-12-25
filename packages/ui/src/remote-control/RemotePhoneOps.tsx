// The window's part of the phone's scheduled-task editor (row 3219, specs/remote-control.md, "Opt-in phone pages").
// Main relays one operation at a time; this window runs it through the same automation service as the Mac's
// editor and answers. It keeps no state, and it answers "failed" while remote control is off.
import { useEffect, useRef } from "react";
import type { OrvletAutomation } from "@orvlet/shared";
import { remoteControlPhoneOpRequestSchema, type PhoneScheduleView, type RemoteControlPhoneOpRequest } from "@orvlet/shared/remoteControlPhoneOps";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import { completeNewModelSelection } from "@orvlet/provider";
import { logger } from "@/logger.js";

function view(automation: OrvletAutomation): PhoneScheduleView {
  return {
    automationId: automation.automationId,
    title: automation.title,
    prompt: automation.prompt,
    cronExpr: automation.cronExpr,
    enabled: automation.enabled,
    nextRunAt: automation.nextRunAt ?? null,
    lastRunAt: automation.lastRunAt ?? null,
    lastError: automation.lastError ?? null,
    model: automation.modelSelection ? { providerId: automation.modelSelection.providerId, modelId: automation.modelSelection.modelId } : null,
    ...(automation.baseBranch ? { baseBranch: automation.baseBranch } : {}),
    lifecycleStatus: automation.lifecycleStatus,
  };
}

type SelectionService = NonNullable<ReturnType<typeof useBaseWorkspaceServices>["modelSelectionService"]>;

/**
 * A scheduled run needs a complete model choice: a model that offers thinking levels also needs one. The phone
 * picks only a model, so the level is completed the way the Mac's editor completes a new pick; a choice the Mac still cannot use is refused with the reason (row 3219).
 */
async function completeSelection(service: SelectionService | undefined, picked: { providerId: string; modelId: string }): Promise<ModelSelection> {
  const base = { providerId: picked.providerId, modelId: picked.modelId } as ModelSelection;
  if (!service) return base;
  const view = await service.getView({ selection: base });
  if (!view.selectionIssue) return view.effectiveSelection ?? base;
  // The Mac editor's own rule for a newly picked model: complete it with the model's own thinking level.
  const filled = completeNewModelSelection(view, base);
  if (filled) {
    const again = await service.getView({ selection: filled });
    if (!again.selectionIssue) return again.effectiveSelection ?? filled;
  }
  throw new Error("That model cannot be used for a scheduled task yet. Open it on the Mac and choose its thinking level.");
}

export function RemotePhoneOps() {
  const platform = useOptionalPlatform();
  const { orvletAgentService } = useServices();
  const { modelSelectionService } = useBaseWorkspaceServices();
  const serviceRef = useRef(orvletAgentService);
  serviceRef.current = orvletAgentService;
  const selectionRef = useRef(modelSelectionService);
  selectionRef.current = modelSelectionService;

  useEffect(() => {
    if (!platform?.onRemoteControlPhoneOp) return undefined;
    return platform.onRemoteControlPhoneOp((raw) => {
      const parsed = remoteControlPhoneOpRequestSchema.safeParse(raw);
      const requestId = (raw as { requestId?: string } | null)?.requestId ?? "";
      const answer = (result: { ok: boolean; message?: string; data?: unknown }) => platform.reportRemoteControlPhoneOpResult?.({ requestId, ...result });
      if (!parsed.success) {
        answer({ ok: false, message: "That request is not valid." });
        return;
      }
      void run(parsed.data, serviceRef.current, selectionRef.current).then(answer, (error: unknown) => {
        logger.warn("[remote-control] phone schedule request failed", error);
        answer({ ok: false, message: error instanceof Error ? error.message.slice(0, 280) : "The Mac could not do that." });
      });
    });
  }, [platform]);
  return null;
}

async function run(request: RemoteControlPhoneOpRequest, service: ReturnType<typeof useServices>["orvletAgentService"], selectionService: SelectionService | undefined): Promise<{ ok: boolean; message?: string; data?: unknown }> {
  const target = { workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}) };
  const input = request.input ?? {};
  switch (request.op) {
    case "schedules.list": {
      const all = await service.listAutomations(target);
      return { ok: true, data: { schedules: all.filter((item) => !item.eventTrigger && !item.manualOnly).map(view) } };
    }
    case "schedules.create": {
      if (!input.title?.trim() || !input.prompt?.trim() || !input.cronExpr?.trim()) return { ok: false, message: "Give the task a name, a prompt and a schedule." };
      const created = await service.createAutomation({
        ...target,
        title: input.title.trim(),
        prompt: input.prompt,
        cronExpr: input.cronExpr.trim(),
        recurring: true,
        ...(input.baseBranch?.trim() ? { baseBranch: input.baseBranch.trim() } : {}),
        ...(input.model ? { modelSelection: await completeSelection(selectionService, input.model) } : {}),
      });
      return { ok: true, data: { schedule: view(created) } };
    }
    case "schedules.update": {
      if (!request.automationId) return { ok: false, message: "Choose a scheduled task." };
      const updated = await service.updateAutomation({
        ...target,
        automationId: request.automationId,
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.cronExpr !== undefined ? { cronExpr: input.cronExpr.trim() } : {}),
        ...(input.model !== undefined ? { modelSelection: input.model ? await completeSelection(selectionService, input.model) : null } : {}),
        ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch.trim() || null } : {}),
        scheduleEditedByUser: true,
      });
      if (!updated) return { ok: false, message: "That scheduled task is gone." };
      if (input.enabled !== undefined && input.enabled !== updated.enabled) await service.setAutomationEnabled({ ...target, automationId: request.automationId, enabled: input.enabled });
      const after = (await service.listAutomations(target)).find((item) => item.automationId === request.automationId);
      return { ok: true, data: { schedule: view(after ?? updated) } };
    }
    case "schedules.setEnabled": {
      if (!request.automationId || input.enabled === undefined) return { ok: false, message: "Choose a scheduled task." };
      await service.setAutomationEnabled({ ...target, automationId: request.automationId, enabled: input.enabled });
      return { ok: true };
    }
    case "schedules.delete": {
      if (!request.automationId) return { ok: false, message: "Choose a scheduled task." };
      await service.deleteAutomation({ ...target, automationId: request.automationId });
      return { ok: true };
    }
  }
}
