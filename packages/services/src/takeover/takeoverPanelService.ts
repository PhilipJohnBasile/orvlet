// The panel's face of the takeover session (specs/takeover-audit.md, "Ownership and interface"):
// the browser pane reads who holds control and the recorded audit, and saves or re-opens the
// exported audit for replay. Saving is the user's action and writes only the ordered decisions.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseTakeoverAuditFile } from "@orvlet/shared/takeover-audit";
import type {
  ITakeoverPanelService,
  ITakeoverService,
  TakeoverPanelState,
} from "./takeoverService.js";

/** Where the panel saves a task's exported audit; readable, inside the project it belongs to. */
export function takeoverAuditExportPath(workspacePath: string, taskId: string): string {
  const safe = taskId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 120) || "task";
  return join(workspacePath, ".orvlet", "takeover-audits", `${safe}.json`);
}

export function createTakeoverPanelService(service: ITakeoverService): ITakeoverPanelService {
  async function getState(params: { taskKey: string }): Promise<TakeoverPanelState> {
    const state = await service.ensureLoaded(params.taskKey);
    return {
      owner: state.owner,
      ...(state.pendingStep ? { pendingStep: state.pendingStep } : {}),
      audit: service.describeAudit(params.taskKey),
      auditCount: state.audit.length,
    };
  }
  return {
    getState,
    async takeControl(params) {
      service.takeControl(params.taskKey);
      return getState(params);
    },
    async handBack(params) {
      service.handBack(params.taskKey);
      return getState(params);
    },
    async saveAudit(params) {
      const file = service.exportAudit(params.taskKey);
      const path = takeoverAuditExportPath(params.workspacePath, params.taskId);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, "utf8");
      await rename(temporary, path);
      return { path, entries: file.entries.length };
    },
    async replayAudit(params) {
      const path = takeoverAuditExportPath(params.workspacePath, params.taskId);
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch {
        return { ok: false, reason: "There is no saved audit for this task yet." };
      }
      const parsed = parseTakeoverAuditFile(text);
      if (typeof parsed === "string") return { ok: false, reason: parsed };
      return { ok: true, entries: parsed.entries.map((entry) => `${entry.seq}. ${entry.kind} ${entry.tool ?? ""}${entry.step !== undefined ? ` (step ${entry.step})` : ""}`.trim()) };
    },
    onDidChange(listener) {
      return service.onDidChange((event) => listener({ taskKey: event.taskKey }));
    },

  };
}
