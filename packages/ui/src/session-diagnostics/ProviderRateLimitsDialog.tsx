import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import {
  formatProviderRateLimitLines,
  type ProviderRateLimitSnapshot,
} from "@orvlet/shared/provider-rate-limits";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { CliProxyHubLimitsSection } from "@/session-diagnostics/CliProxyHubLimitsSection.js";
import {
  useProviderRateLimitsStore,
  type ProviderRateLimitsTarget,
} from "@/store/providerRateLimitsStore.js";

type LoadState =
  | { status: "loading" }
  | { status: "done"; providers: ProviderRateLimitSnapshot[]; readAtMs: number; accountNames: ReadonlyMap<string, string> }
  | { status: "failed"; message: string }
  | { status: "unavailable" };

/** Lines per provider, as the CLI prints them (also used by tests). */
export function summarizeProviderRateLimits(
  providers: readonly ProviderRateLimitSnapshot[],
  nowMs: number,
  accountNames: ReadonlyMap<string, string> = new Map(),
): Array<{ key: string; providerId: string; lines: string[] }> {
  return providers.map((snapshot) => ({
    key: `${snapshot.providerId}:${snapshot.credentialRef ?? ""}`,
    providerId: snapshot.providerId,
    lines: formatProviderRateLimitLines(snapshot, {
      nowMs,
      describeCredential: (ref) => {
        const name = accountNames.get(ref);
        return name ? `account ${name}` : undefined;
      },
    }),
  }));
}

type AccountsView = {
  providers: ReadonlyArray<{
    effectiveConfig: {
      access?: { accounts?: { entries: ReadonlyArray<{ name: string; credentialRef?: string | null }> } | null } | null;
    };
  }>;
};

/** Account names by saved-credential reference, from this Mac's provider settings. */
export function accountNamesFromView(view: AccountsView): Map<string, string> {
  const names = new Map<string, string>();
  for (const provider of view.providers) {
    for (const entry of provider.effectiveConfig.access?.accounts?.entries ?? []) {
      if (entry.credentialRef) names.set(entry.credentialRef, entry.name);
    }
  }
  return names;
}

function useProviderRateLimits(target: ProviderRateLimitsTarget | null) {
  const { orvletAgentService, providerSettingsService } = useServices();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const versionRef = useRef(0);
  const load = useCallback(async () => {
    if (!target) return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    if (typeof orvletAgentService.readProviderRateLimits !== "function") {
      setState({ status: "unavailable" });
      return;
    }
    setState({ status: "loading" });
    try {
      const result = await orvletAgentService.readProviderRateLimits({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        sessionId: target.taskId,
      });
      // Names are a convenience: without them a record names its credential by reference.
      const accountNames = await providerSettingsService
        .getView()
        .then((view) => accountNamesFromView(view))
        .catch(() => new Map<string, string>());
      if (versionRef.current === version) {
        setState({ status: "done", providers: result.providers, readAtMs: Date.now(), accountNames });
      }
    } catch (error) {
      logger.warn("[rate-limits] could not read provider rate limits", error);
      if (versionRef.current === version) {
        setState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      }
    }
  }, [orvletAgentService, providerSettingsService, target]);
  useEffect(() => {
    void load();
  }, [load]);
  return { state, reload: load };
}

/**
 * "Provider rate limits" (specs/rate-limits-and-reset.md): what each provider reported in the
 * rate-limit headers of its last response to the task's agent. Nothing is estimated.
 */
export function ProviderRateLimitsDialog({
  target,
  onOpenChange,
}: {
  target: ProviderRateLimitsTarget | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { state, reload } = useProviderRateLimits(target);
  const groups =
    state.status === "done" ? summarizeProviderRateLimits(state.providers, state.readAtMs, state.accountNames) : [];

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-provider-rate-limits-dialog="">
        <DialogHeader>
          <DialogTitle>Provider rate limits</DialogTitle>
          <DialogDescription>
            Values come from the rate-limit headers of each provider's last response to this workspace's
            agent. Orvlet never estimates them.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={state.status === "loading" || state.status === "unavailable"}
            data-provider-rate-limits-refresh=""
            onClick={() => void reload()}
          >
            {state.status === "loading" ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
            )}
            {state.status === "failed" ? "Retry" : "Refresh"}
          </Button>
        </div>
        {state.status === "failed" ? (
          <p className="text-ui-base text-destructive" role="alert">
            The rate limits could not be read: {state.message}
          </p>
        ) : null}
        {state.status === "unavailable" ? (
          <p className="text-ui-base text-foreground-subtle">This workspace's agent cannot show rate limits.</p>
        ) : null}
        {state.status === "done" && groups.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle" data-provider-rate-limits-empty="">
            No provider has reported rate limits since the agent started. Local servers usually send none.
          </p>
        ) : null}
        {groups.length > 0 ? (
          <ul className="max-h-[60vh] space-y-3 overflow-auto" data-provider-rate-limits-list="">
            {groups.map((group) => (
              <li key={group.key} className="space-y-0.5 rounded-md border border-border p-3">
                <p className="text-ui-base font-medium text-foreground break-all">{group.lines[0]}</p>
                {group.lines.slice(1).map((line) => (
                  <p key={line} className="text-ui-sm text-foreground-subtle break-all">
                    {line}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        ) : null}
        <CliProxyHubLimitsSection />
      </DialogContent>
    </Dialog>
  );
}

/** The window's single dialog host; `/limits` opens it through the store. */
export function ProviderRateLimitsDialogHost() {
  const target = useProviderRateLimitsStore((state) => state.target);
  const close = useProviderRateLimitsStore((state) => state.close);
  return <ProviderRateLimitsDialog target={target} onOpenChange={(open) => !open && close()} />;
}
