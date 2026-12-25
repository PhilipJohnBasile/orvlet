import { useCallback, useEffect, useState } from "react";
import type { PendingOrvletShareLink } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { OrvletLinkSheet } from "@/sharing/OrvletLinkSheet.js";

/**
 * Shows the confirmation sheet for `orvlet://` recipe and extension links Main addressed to this
 * window (specs/orvlet-links.md). Main keeps the links until the visible workspace shell takes
 * them; one sheet at a time, in arrival order.
 */
export function OrvletLinkHost({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string;
  workspaceIdentity?: string;
}) {
  const platform = useOptionalPlatform();
  const [queue, setQueue] = useState<PendingOrvletShareLink[]>([]);

  const take = useCallback(async () => {
    if (!platform?.takePendingOrvletLinks) return;
    try {
      const links = await platform.takePendingOrvletLinks();
      if (links.length === 0) return;
      setQueue((current) => [...current, ...links.filter((link) => !current.some((item) => item.id === link.id))]);
    } catch (error) {
      logger.warn("[share-link] taking links failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }, [platform]);

  useEffect(() => {
    void take();
    return platform?.onOrvletLinksOpened?.(() => void take());
  }, [platform, take]);

  const current = queue[0] ?? null;
  if (!current) return null;
  return (
    <OrvletLinkSheet
      key={current.id}
      entry={current}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      onClose={() => setQueue((items) => items.slice(1))}
    />
  );
}
