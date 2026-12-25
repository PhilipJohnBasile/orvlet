// The composer's view of IDE companion context (specs/ide-companion.md, "The chip"): the project's
// visible context from the window's ideContextStore, the items an included context adds to the
// message, and include / remove / consume. A remote project never shows IDE context.
import { useCallback, useMemo } from "react";
import { ideContextPromptItems } from "@orvlet/shared";
import {
  consumeIdeContext,
  removeIdeContext,
  setIdeContextIncluded,
  useIdeContext,
} from "@/mcp-bridge/ideContextStore.js";

export function useComposerIdeContext(options: { workspaceKey: string; remote: boolean }) {
  const workspace = options.remote ? null : options.workspaceKey;
  const entry = useIdeContext(workspace);
  const includedItems = useMemo(
    () => (entry?.included ? ideContextPromptItems(entry.context) : []),
    [entry],
  );
  const setIncluded = useCallback(
    (included: boolean) => {
      if (workspace) setIdeContextIncluded(workspace, included);
    },
    [workspace],
  );
  const remove = useCallback(() => {
    if (workspace) removeIdeContext(workspace);
  }, [workspace]);
  /** After a successful send: the sent context is removed, so it is not attached twice. */
  const consume = useCallback(
    (sequence: number) => {
      if (workspace) consumeIdeContext(workspace, sequence);
    },
    [workspace],
  );
  return useMemo(
    () => ({ entry, includedItems, setIncluded, remove, consume }),
    [consume, entry, includedItems, remove, setIncluded],
  );
}
