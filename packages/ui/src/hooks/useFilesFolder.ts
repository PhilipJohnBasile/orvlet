// The visible Files folder (specs/files-folder.md, row 2517): the user's chosen folder, its files
// listed in place, and the actions to choose, reset or reveal it. The host resolves the setting and
// lists on request; the hook only holds the latest answer.
import { useCallback, useEffect, useRef, useState } from "react";
import type { FilesFolderListing } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";

export interface FilesFolderState {
  status: "unavailable" | "loading" | "ready" | "error";
  listing: FilesFolderListing | null;
  error?: string;
}

export function useFilesFolder() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const setting = settings?.filesFolder ?? "";
  const [state, setState] = useState<FilesFolderState>({ status: "loading", listing: null });
  const requestRef = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    if (!platform?.listFilesFolder) {
      setState({ status: "unavailable", listing: null });
      return;
    }
    setState((previous) => ({
      ...previous,
      status: previous.listing ? previous.status : "loading",
      error: undefined,
    }));
    try {
      const listing = await platform.listFilesFolder(setting);
      if (requestRef.current !== request) return;
      setState({ status: "ready", listing });
    } catch (error) {
      if (requestRef.current !== request) return;
      setState({
        status: "error",
        listing: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [platform, setting]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const choose = useCallback(async () => {
    const chosen = await platform?.selectDirectory();
    if (!chosen) return false;
    await update({ filesFolder: chosen });
    return true;
  }, [platform, update]);

  const reset = useCallback(async () => {
    await update({ filesFolder: "" });
  }, [update]);

  const reveal = useCallback(async () => {
    if (!platform || !state.listing?.folder) return;
    await platform.openInFileManager(state.listing.folder);
  }, [platform, state.listing?.folder]);

  /** The absolute folder for writers (Outputs "Save to Files folder"), created when missing. */
  const ensure = useCallback(async (): Promise<string | null> => {
    if (!platform?.ensureFilesFolder) return null;
    try {
      return await platform.ensureFilesFolder(setting);
    } catch {
      return null;
    }
  }, [platform, setting]);

  return { ...state, setting, refresh, choose, reset, reveal, ensure };
}
