import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createRoutingLog, defaultRoutingLogFile } from "@orvlet/shared/node/routing-log";
import type { SpecialistRoutingRequest, SpecialistRoutingResult } from "@orvlet/shared/specialist-workbench";

const PATHS = new Set(["deterministic", "model", "model-timeout", "model-unavailable", "tool-agent-loop", "error"]);

/** Specialists tab (row 2741): one rotating local log line per routed turn; never breaks a reply. */
export function installSpecialistRoutingIpc(dataRoot: string): void {
  const log = createRoutingLog({ file: defaultRoutingLogFile(dataRoot) });
  ipcMain.handle(PlatformChannels.SpecialistRouting, async (_event, payload: unknown): Promise<SpecialistRoutingResult> => {
    const request = payload as SpecialistRoutingRequest | undefined;
    if (request?.action === "log") {
      if (!PATHS.has(request.path) || typeof request.query !== "string" || !Number.isFinite(request.latencyMs)) {
        return { ok: false, error: "A routing log entry needs a known path, a query and a latency.", entries: [] };
      }
      const logged = await log.logTurn(request.path, request.latencyMs, request.query, request.intent ? { intent: String(request.intent).slice(0, 80) } : {});
      return { ok: true, logged, entries: [] };
    }
    if (request?.action === "read") {
      const limit = Math.min(Math.max(Math.trunc(request.limit ?? 20), 1), 200);
      return { ok: true, entries: await log.readRecent(limit) };
    }
    return { ok: false, error: "Unknown routing log request.", entries: [] };
  });
}
