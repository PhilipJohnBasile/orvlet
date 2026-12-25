import type { IOrvletTaskService } from "@orvlet/services";
import { validateAppControlTargetConfig } from "@orvlet/shared";
import { mcpBridgeTaskSetConfigParamsSchema, MCP_BRIDGE_TASK_MODES } from "@orvlet/shared/mcp-bridge";

/** Main's confirmation and caller ceiling precede this owner-routed whole-request preflight. */
export async function setMcpBridgeTaskConfig(service: Pick<IOrvletTaskService, "getTaskConfigOptions" | "setModel" | "getTaskModelSelection" | "setConfigOption">, raw: unknown) {
  const params = mcpBridgeTaskSetConfigParamsSchema.parse(raw);
  const options = await service.getTaskConfigOptions({ taskId: params.taskId });
  const invalid = validateAppControlTargetConfig({ taskId: params.taskId, options, model: params.model, mode: params.mode });
  if (invalid) throw new Error(invalid);
  const traceId = `session-${params.taskId}`;
  const result: { taskId: string; model?: { providerId: string; modelId: string }; mode?: string } = { taskId: params.taskId };
  if (params.model) {
    await service.setModel({ taskId: params.taskId, traceId, modelSelection: { providerId: params.model.providerId, modelId: params.model.modelId, ...(params.model.reasoningLevel !== undefined ? { options: { reasoningLevel: params.model.reasoningLevel } } : {}) } });
    const now = await service.getTaskModelSelection({ taskId: params.taskId });
    result.model = now ? { providerId: now.providerId, modelId: now.modelId } : { providerId: params.model.providerId, modelId: params.model.modelId };
  }
  if (params.mode !== undefined) {
    const after = await service.setConfigOption({ taskId: params.taskId, traceId, configId: "mode", value: params.mode });
    const value = after.find((option) => option.id === "mode")?.currentValue;
    result.mode = typeof value === "string" && (MCP_BRIDGE_TASK_MODES as readonly string[]).includes(value) ? value : params.mode;
  }
  return result;
}
