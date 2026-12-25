import { useCallback, useEffect, useState } from "react";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { McpBundleDialog } from "@/settings/McpBundleDialog.js";

/**
 * Shows the MCP bundle install dialog when a .mcpb/.dxt file is opened with Orvlet
 * (specs/mcp-bundles.md). Main queues the paths; this window takes them when it mounts and when
 * Main says a new one arrived. The bundle is only reviewed until the user presses Install.
 */
export function McpBundleOpenFileHost() {
  const platform = useOptionalPlatform();
  const service = useOptionalBaseWorkspaceServices()?.mcpBundleService;
  const [queue, setQueue] = useState<string[]>([]);

  const take = useCallback(async () => {
    if (!platform?.takePendingMcpBundleFiles) return;
    try {
      const paths = await platform.takePendingMcpBundleFiles();
      if (paths.length > 0) setQueue((current) => [...current, ...paths.filter((path) => !current.includes(path))]);
    } catch (error) {
      logger.warn("[mcp-bundles] taking opened files failed", error);
    }
  }, [platform]);

  useEffect(() => {
    if (!service) return;
    void take();
    return platform?.onMcpBundleFilesOpened?.(() => void take());
  }, [platform, service, take]);

  const current = queue[0] ?? null;
  if (!service || !current) return null;
  return (
    <McpBundleDialog
      open
      service={service}
      initialFilePath={current}
      onOpenChange={(open) => {
        if (!open) setQueue((items) => items.slice(1));
      }}
    />
  );
}
