/**
 * The persistent safe-mode banner (specs/safe-mode.md; ledger row 1650): while this launch is in
 * safe mode it lists what was skipped and offers Restart Normally. Nothing is dismissed or saved.
 */
import { useEffect, useState } from "react";
import { DesktopCommandIds, type SafeModeState } from "@orvlet/shared";
import type { SafeModeConfiguredItems } from "@orvlet/shared/safe-mode";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { logger } from "@/logger.js";

export function SafeModeBanner() {
  const platform = usePlatform();
  const [state, setState] = useState<SafeModeState | null>(null);
  const [configured, setConfigured] = useState<SafeModeConfiguredItems | null>(null);
  const { systemService } = useServices();
  const workspacePath = useTabStore((tabs) => tabs.activeWorkspacePath);
  const workspaceIdentity = useTabStore((tabs) => tabs.activeWorkspaceIdentity ?? undefined);
  useEffect(() => {
    let cancelled = false;
    platform
      .getSafeModeState?.()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch((error: unknown) => {
        logger.warn("[safe-mode] state read failed", { error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [platform]);
  // The configured MCP servers and hooks this run skips, named so the user can find the broken one.
  // A remote project's files are on its own host, so only the user's file is read for it.
  const remote = Boolean(workspaceIdentity?.trim() && workspaceIdentity.trim() !== workspacePath);
  useEffect(() => {
    if (!state?.active || !systemService.listSafeModeConfiguredItems) return;
    let cancelled = false;
    systemService
      .listSafeModeConfiguredItems(workspacePath && !remote ? { workspacePath } : {})
      .then((items) => {
        if (!cancelled) setConfigured(items);
      })
      .catch((error: unknown) => {
        logger.warn("[safe-mode] configured items read failed", { error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [state?.active, systemService, workspacePath, remote]);
  if (!state?.active) return null;
  return (
    <div
      role="status"
      data-testid="safe-mode-banner"
      className="fixed top-2 left-1/2 z-50 flex max-w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-3 py-1.5 shadow-lg"
    >
      <p className="min-w-0 flex-1 text-ui-base text-foreground">
        <span className="font-semibold">Safe mode.</span> Off for this run: {state.skipped.join(", ")}. No setting
        or file was changed.
        {configured && configured.mcpServers.length > 0 ? (
          <span className="block" data-testid="safe-mode-skipped-mcp">
            MCP servers not started: {configured.mcpServers.map((server) => `${server.name} (${server.source})`).join(", ")}.
          </span>
        ) : null}
        {configured && configured.hooks.length > 0 ? (
          <span className="block" data-testid="safe-mode-skipped-hooks">
            Hooks not run:{" "}
            {configured.hooks
              .map((hook) => `${hook.event}${hook.count > 1 ? ` ×${hook.count}` : ""} (${hook.source})`)
              .join(", ")}
            .
          </span>
        ) : null}
      </p>
      <Button
        size="sm"
        variant="outline"
        data-testid="safe-mode-restart-normally"
        onClick={() => void platform.executeDesktopCommand(DesktopCommandIds.RestartNormally)}
      >
        Restart normally
      </Button>
    </div>
  );
}
