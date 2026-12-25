import { useEffect, useMemo, useRef, useState } from "react";
import type { IOrvletTaskService } from "@orvlet/services";
import type { ModelSelection } from "@orvlet/shared";
import {
  claudeExportInspectionSchema,
  claudeExportCommitResultSchema,
  type ClaudeExportInspection,
  type ClaudeExportCommitResult,
} from "@orvlet/shared/claude-data-export";
import { errorText, type ProjectAuthoringTarget } from "./projectAuthoringRequests.js";

export function useClaudeDataExportImport(
  service: IOrvletTaskService,
  target: ProjectAuthoringTarget,
) {
  const owner = useMemo(
    () => ({
      service,
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
    }),
    [service, target.workspacePath, target.workspaceIdentity],
  );
  const current = useRef<typeof owner | null>(owner);
  current.current = owner;
  const active = useRef<typeof owner | null>(null);
  const staged = useRef<{ owner: typeof owner; inspection: ClaudeExportInspection } | null>(null);
  const [inspection, setInspection] = useState<ClaudeExportInspection | null>(null);
  const [results, setResults] = useState<ClaudeExportCommitResult["results"]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const release = (entry: NonNullable<typeof staged.current>) => {
    void entry.owner.service
      .releaseClaudeDataExport?.({
        workspacePath: entry.owner.workspacePath,
        workspaceIdentity: entry.owner.workspaceIdentity,
        token: entry.inspection.token,
      })
      .catch(() => undefined);
  };
  useEffect(() => {
    current.current = owner;
    setInspection(null);
    setResults([]);
    setError(null);
    setBusy(false);
    return () => {
      if (current.current === owner) current.current = null;
      if (staged.current?.owner === owner) {
        release(staged.current);
        staged.current = null;
      }
    };
  }, [owner]);
  function clear() {
    if (staged.current) release(staged.current);
    staged.current = null;
    setInspection(null);
    setResults([]);
    setError(null);
  }
  async function inspect(filePath: string) {
    if (current.current !== owner || active.current === owner) return;
    active.current = owner;
    setBusy(true);
    clear();
    try {
      if (!service.inspectClaudeDataExport)
        throw new Error("This Host does not support Claude ZIP import.");
      const preview = claudeExportInspectionSchema.parse(
        await service.inspectClaudeDataExport({
          workspacePath: owner.workspacePath,
          workspaceIdentity: owner.workspaceIdentity,
          filePath,
        }),
      );
      const entry = { owner, inspection: preview };
      if (current.current !== owner) {
        release(entry);
        return;
      }
      staged.current = entry;
      setInspection(preview);
    } catch (failure) {
      if (current.current === owner) setError(errorText(failure));
    } finally {
      if (active.current === owner) active.current = null;
      if (current.current === owner) setBusy(false);
    }
  }
  async function commit(entryIds: string[], getModel: () => Promise<ModelSelection | undefined>) {
    const entry = staged.current;
    if (
      current.current !== owner ||
      active.current === owner ||
      !entry ||
      entry.owner !== owner ||
      !entryIds.length
    )
      return;
    active.current = owner;
    setBusy(true);
    setError(null);
    try {
      if (!service.importClaudeDataExport)
        throw new Error("This Host does not support Claude ZIP import.");
      const model = await getModel();
      if (current.current !== owner || staged.current !== entry) return;
      const result = claudeExportCommitResultSchema.parse(
        await service.importClaudeDataExport({
          workspacePath: owner.workspacePath,
          workspaceIdentity: owner.workspaceIdentity,
          token: entry.inspection.token,
          entryIds,
          ...(model ? { model } : {}),
        }),
      );
      if (current.current === owner && staged.current === entry) {
        setResults((previous) => [
          ...previous.filter(
            (item) => !result.results.some((next) => next.entryId === item.entryId),
          ),
          ...result.results,
        ]);
      }
    } catch (failure) {
      if (current.current === owner) setError(errorText(failure));
    } finally {
      if (active.current === owner) active.current = null;
      if (current.current === owner) setBusy(false);
    }
  }
  return {
    inspection: staged.current?.owner === owner ? inspection : null,
    results,
    busy,
    error,
    inspect,
    commit,
    clear,
  };
}
