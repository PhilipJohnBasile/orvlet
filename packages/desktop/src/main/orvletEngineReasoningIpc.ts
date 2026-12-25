import { ipcMain } from "electron";
import { PlatformChannels, engineReasoningEndRequestSchema, type EngineReasoningEndResult } from "@orvlet/shared";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import { endOrvletEngineReasoning } from "./orvletEngineReasoning.js";

/** Stop thinking from a task's reasoning row (specs/orvlet-engine-cache-and-reasoning.md). */
export function registerOrvletEngineReasoningIpcHandler(supervisor: () => OrvletEngineSupervisor | null): void {
  ipcMain.handle(PlatformChannels.EndEngineReasoning, async (_event, payload: unknown): Promise<EngineReasoningEndResult> => {
    const parsed = engineReasoningEndRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, reason: "failed", message: "Stop thinking sent an invalid request." };
    return endOrvletEngineReasoning(supervisor(), parsed.data.sessionId);
  });
}
