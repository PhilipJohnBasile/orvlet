import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  CLAUDE_EXPORT_MAX_PREVIEW_BYTES,
  CLAUDE_EXPORT_MAX_STAGED_BYTES,
  claudeExportInspectSchema,
  claudeExportTokenSchema,
  claudeExportCommitSchema,
  claudeExportInspectionSchema,
  type ClaudeExportInspection,
  type ClaudeExportCommitResult,
} from "@orvlet/shared/claude-data-export";
import {
  convertClaudeDataExport,
  type ConvertedClaudeExport,
} from "@orvlet/shared/claude-data-export-converter";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import { readClaudeDataExportArchive } from "./claudeDataExportArchive.js";

interface Staged {
  workspaceKey: string;
  workspaceLease: object;
  inspection: ClaudeExportInspection;
  converted: ConvertedClaudeExport;
  succeeded: Map<string, string>;
  flight?: { selection: string; promise: Promise<ClaudeExportCommitResult> };
}
const workspaceKey = (target: { workspacePath: string; workspaceIdentity?: string }) => {
  if (
    !isAbsolute(target.workspacePath) ||
    (target.workspaceIdentity?.trim() && target.workspaceIdentity.trim() !== target.workspacePath)
  )
    throw new Error(
      "Choose an open local project for this import; remote workspaces are unsupported.",
    );
  return target.workspaceIdentity?.trim() || target.workspacePath;
};

/** Review state only; every durable task is created by the existing task service owner. */
export function createClaudeDataExportImport(deps: {
  importBundle: (
    params: Parameters<IOrvletTaskService["importTaskBundle"]>[0],
    onCreated: (taskId: string) => void,
  ) => ReturnType<IOrvletTaskService["importTaskBundle"]>;
  admission: (target: { workspacePath: string; workspaceIdentity?: string }) => Promise<object>;
  readArchive?: typeof readClaudeDataExportArchive;
  now?: () => number;
}) {
  const staged = new Map<string, Staged>(),
    now = deps.now ?? Date.now;
  let disposed = false,
    inspecting = false;
  function prune() {
    for (const [token, entry] of staged)
      if (!entry.flight && entry.inspection.expiresAt <= now()) staged.delete(token);
  }
  const timer = setInterval(prune, 60_000);
  timer.unref();
  function current(raw: unknown) {
    const request = claudeExportTokenSchema.parse(raw),
      key = workspaceKey(request);
    prune();
    const entry = staged.get(request.token);
    if (disposed || !entry || entry.workspaceKey !== key || entry.inspection.expiresAt <= now())
      throw new Error(
        "This import preview expired or belongs to another workspace. Choose the archive again.",
      );
    return { request, entry };
  }
  return {
    async inspect(raw: unknown): Promise<ClaudeExportInspection> {
      const request = claudeExportInspectSchema.parse(raw),
        key = workspaceKey(request);
      if (disposed) throw new Error("The import owner is unavailable.");
      if (inspecting) throw new Error("Another export inspection is in progress.");
      inspecting = true;
      try {
        const workspaceLease = await deps.admission(request);
        const archive = await (deps.readArchive ?? readClaudeDataExportArchive)(request.filePath);
        if (disposed) throw new Error("The import owner closed during inspection.");
        if ((await deps.admission(request)) !== workspaceLease || disposed)
          throw new Error("The project owner changed during inspection. Choose the archive again.");
        const converted = convertClaudeDataExport(archive.value, new Date(now()));
        const inspection = claudeExportInspectionSchema.parse({
          token: randomUUID(),
          fileName: archive.fileName,
          sha256: archive.sha256,
          expiresAt: now() + 15 * 60_000,
          rows: converted.rows,
        });
        if (Buffer.byteLength(JSON.stringify(inspection), "utf8") > CLAUDE_EXPORT_MAX_PREVIEW_BYTES)
          throw new Error("The preview exceeds 2 MiB; choose a smaller export.");
        prune();
        const total = () =>
          [...staged.values()].reduce((sum, entry) => sum + entry.converted.bytes, converted.bytes);
        for (const [token, entry] of staged) {
          if (staged.size < 2 && total() <= CLAUDE_EXPORT_MAX_STAGED_BYTES) break;
          if (!entry.flight) staged.delete(token);
        }
        if (staged.size >= 2 || total() > CLAUDE_EXPORT_MAX_STAGED_BYTES)
          throw new Error("Finish the active import before inspecting another export.");
        staged.set(inspection.token, {
          workspaceKey: key,
          workspaceLease,
          inspection,
          converted,
          succeeded: new Map(),
        });
        return structuredClone(inspection);
      } finally {
        inspecting = false;
      }
    },
    commit(raw: unknown): Promise<ClaudeExportCommitResult> {
      const request = claudeExportCommitSchema.parse(raw);
      const { entry } = current({
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        token: request.token,
      });
      const selected = [...new Set(request.entryIds)];
      if (selected.some((id) => !entry.converted.bundles.has(id)))
        throw new Error("The selection includes an unavailable conversation or branch.");
      const selection = JSON.stringify([...selected].sort());
      if (entry.flight) {
        if (entry.flight.selection !== selection)
          throw new Error("Another selection is already importing.");
        return entry.flight.promise;
      }
      const promise = Promise.resolve()
        .then(async () => {
          const results: ClaudeExportCommitResult["results"] = [];
          for (const entryId of selected) {
            const existing = entry.succeeded.get(entryId);
            if (existing) {
              results.push({ entryId, taskId: existing });
              continue;
            }
            if (disposed || staged.get(request.token) !== entry) {
              results.push({
                entryId,
                error: "The import owner closed. Already created tasks remain saved.",
              });
              continue;
            }
            try {
              if (
                (await deps.admission(request)) !== entry.workspaceLease ||
                disposed ||
                staged.get(request.token) !== entry
              )
                throw new Error("The project owner is no longer available.");
              const meta = await deps.importBundle(
                {
                  workspacePath: request.workspacePath,
                  ...(request.model ? { model: request.model } : {}),
                  bundle: entry.converted.bundles.get(entryId)!,
                  fileName: entry.inspection.fileName,
                },
                (taskId) => {
                  entry.succeeded.set(entryId, taskId);
                },
              );
              // Record immediately after durable creation, before any UI notification or later import.
              entry.succeeded.set(entryId, meta.taskId);
              results.push({ entryId, taskId: meta.taskId });
            } catch {
              const created = entry.succeeded.get(entryId);
              results.push(
                created
                  ? { entryId, taskId: created }
                  : {
                      entryId,
                      error:
                        "This task could not be created. Retry this branch; completed imports will not be duplicated.",
                    },
              );
            }
          }
          return { results };
        })
        .finally(() => {
          entry.flight = undefined;
        });
      entry.flight = { selection, promise };
      return promise;
    },
    release(raw: unknown): void {
      const { request, entry } = current(raw);
      if (entry.flight) throw new Error("An active import cannot be released.");
      staged.delete(request.token);
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      staged.clear();
    },
  };
}
