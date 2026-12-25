/**
 * The Images panel canvas's edit history and reusable designs
 * (specs/orvlet-engine-image-editing.md, "Image workspace"), read and changed through the
 * platform's one workspace operation. Without the operation (a platform that has no desktop
 * engine) the workspace is empty and every change reports why it is unavailable.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ImageDesign, ImageEditRecord, ImageWorkspaceRequest, ImageWorkspaceResult } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";

export interface ImageWorkspaceState {
  readonly edits: readonly ImageEditRecord[];
  readonly designs: readonly ImageDesign[];
  readonly missing: ReadonlySet<string>;
  /** The last operation's failure, shown to the user. */
  readonly error: string | null;
  readonly available: boolean;
  /** Reload after a generation changed the history. */
  refresh(): Promise<void>;
  run(request: Exclude<ImageWorkspaceRequest, { op: "state" }>): Promise<ImageWorkspaceResult>;
}

export function useImageWorkspace(): ImageWorkspaceState {
  const platform = usePlatform();
  const [edits, setEdits] = useState<readonly ImageEditRecord[]>([]);
  const [designs, setDesigns] = useState<readonly ImageDesign[]>([]);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const apply = useCallback((result: ImageWorkspaceResult) => {
    if (!mounted.current) return;
    if (result.ok) {
      setEdits(result.edits);
      setDesigns(result.designs);
      setMissing(new Set(result.missingImageIds));
      setError(null);
    } else {
      setError(result.message);
    }
  }, []);

  const call = useCallback(async (request: ImageWorkspaceRequest): Promise<ImageWorkspaceResult> => {
    if (!platform.engineImageWorkspace) return { ok: false, message: "The image workspace is available in the desktop app." };
    try {
      const result = await platform.engineImageWorkspace(request);
      apply(result);
      return result;
    } catch (failure) {
      const result: ImageWorkspaceResult = { ok: false, message: failure instanceof Error ? failure.message : String(failure) };
      apply(result);
      return result;
    }
  }, [apply, platform]);

  const refresh = useCallback(async () => { await call({ op: "state" }); }, [call]);
  useEffect(() => { void refresh(); }, [refresh]);

  return {
    edits, designs, missing, error,
    available: Boolean(platform.engineImageWorkspace),
    refresh,
    run: call as ImageWorkspaceState["run"],
  };
}
