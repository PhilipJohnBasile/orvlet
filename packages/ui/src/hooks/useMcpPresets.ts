import { useCallback, useEffect, useRef, useState } from "react";
import type { McpPreset, McpPresetFileInspection } from "@orvlet/shared";
import type { IMcpSyncService } from "@orvlet/services";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

/** The local Host's preset methods (specs/mcp-presets.md). */
export type McpPresetService = Pick<
  IMcpSyncService,
  "listMcpPresets" | "inspectMcpPresetFile" | "saveMcpPresets" | "deleteMcpPreset"
>;

export interface UseMcpPresetsResult {
  /** The Host offers presets in this window. */
  available: boolean;
  /** A file picker is available for importing. */
  canImport: boolean;
  presets: McpPreset[];
  loading: boolean;
  busy: string | null;
  error: string | null;
  /** The staged review of an imported file; nothing of it is saved yet. */
  inspection: McpPresetFileInspection | null;
  refresh(): Promise<void>;
  chooseAndInspectFile(): Promise<void>;
  inspectFile(filePath: string): Promise<void>;
  /** Saves the selected entries of the review; returns how many were saved. */
  saveSelected(keys: string[]): Promise<number>;
  removePreset(id: string): Promise<boolean>;
  discardInspection(): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Saved MCP presets of this Mac. The Host owns them; this hook keeps only a projection that it
 * re-reads after every change, and it never contacts the network or changes MCP servers.
 */
export function useMcpPresets(service: McpPresetService | undefined, active: boolean): UseMcpPresetsResult {
  const platform = useOptionalPlatform();
  const [presets, setPresets] = useState<McpPreset[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<McpPresetFileInspection | null>(null);
  const listRequestRef = useRef(0);
  const inspectRequestRef = useRef(0);
  const available = Boolean(
    service?.listMcpPresets && service.inspectMcpPresetFile && service.saveMcpPresets && service.deleteMcpPreset,
  );

  const refresh = useCallback(async () => {
    if (!service?.listMcpPresets) return;
    const requestId = ++listRequestRef.current;
    setLoading(true);
    try {
      const result = await service.listMcpPresets();
      if (requestId !== listRequestRef.current) return;
      setPresets(result.presets);
      setError(null);
    } catch (listError) {
      if (requestId !== listRequestRef.current) return;
      setError(errorMessage(listError));
    } finally {
      if (requestId === listRequestRef.current) setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    if (!active) return;
    setInspection(null);
    setError(null);
    void refresh();
  }, [active, refresh]);

  const inspectFile = useCallback(
    async (filePath: string) => {
      if (!service?.inspectMcpPresetFile) return;
      const requestId = ++inspectRequestRef.current;
      setBusy("Reading the preset file…");
      setError(null);
      try {
        const result = await service.inspectMcpPresetFile({ filePath });
        if (requestId !== inspectRequestRef.current) return;
        setInspection(result);
      } catch (inspectError) {
        if (requestId !== inspectRequestRef.current) return;
        setError(errorMessage(inspectError));
      } finally {
        if (requestId === inspectRequestRef.current) setBusy(null);
      }
    },
    [service],
  );

  const chooseAndInspectFile = useCallback(async () => {
    const path = await platform?.selectFile();
    if (path) await inspectFile(path);
  }, [inspectFile, platform]);

  const saveSelected = useCallback(
    async (keys: string[]) => {
      if (!service?.saveMcpPresets || !inspection || busy) return 0;
      setBusy("Saving presets…");
      setError(null);
      try {
        const result = await service.saveMcpPresets({ inspectionId: inspection.inspectionId, keys });
        inspectRequestRef.current += 1;
        setInspection(null);
        await refresh();
        return result.saved.length;
      } catch (saveError) {
        setError(errorMessage(saveError));
        return 0;
      } finally {
        setBusy(null);
      }
    },
    [busy, inspection, refresh, service],
  );

  const removePreset = useCallback(
    async (id: string) => {
      if (!service?.deleteMcpPreset || busy) return false;
      setBusy("Deleting the preset…");
      setError(null);
      try {
        const result = await service.deleteMcpPreset({ id });
        await refresh();
        return result.deleted;
      } catch (deleteError) {
        setError(errorMessage(deleteError));
        return false;
      } finally {
        setBusy(null);
      }
    },
    [busy, refresh, service],
  );

  const discardInspection = useCallback(() => {
    inspectRequestRef.current += 1;
    setInspection(null);
    setBusy(null);
  }, []);

  return {
    available,
    canImport: available && Boolean(platform?.selectFile),
    presets,
    loading,
    busy,
    error,
    inspection,
    refresh,
    chooseAndInspectFile,
    inspectFile,
    saveSelected,
    removePreset,
    discardInspection,
  };
}
