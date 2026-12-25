// Read-only CLIProxyAPI hub section of the limits view (row 3120;
// specs/cliproxy-hub-row3120.md). It never contacts the hub on render: only Refresh does, and a
// failure keeps the last successful snapshot visible as stale. No reset or redemption control.
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import {
  describeRateLimitWindow,
  formatRateLimitDuration,
  type ProviderRateLimitWindow,
} from "@orvlet/shared/provider-rate-limits";
import type {
  CliProxyHubAccount,
  CliProxyHubSettingsView,
  CliProxyHubSnapshot,
} from "@orvlet/shared/cliproxy-hub";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

type HubState = {
  configured: boolean;
  snapshot: CliProxyHubSnapshot | null;
  problem: string | null;
  loading: boolean;
};

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function localTime(iso: string): string {
  const date = new Date(iso);
  return Number.isFinite(date.getTime())
    ? date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : iso;
}

/** One reported window, using the same wording as the provider rate-limit dialog. */
export function formatCliProxyHubWindow(window: ProviderRateLimitWindow, nowMs: number): string {
  const parts: string[] = [];
  if (window.remainingFraction !== undefined) {
    parts.push(`${Math.round(window.remainingFraction * 100)}% left`);
  } else if (window.remaining !== undefined && window.limit !== undefined) {
    parts.push(
      `${window.remaining.toLocaleString("en-US")} of ${window.limit.toLocaleString("en-US")} left`,
    );
  } else if (window.remaining !== undefined) {
    parts.push(`${window.remaining.toLocaleString("en-US")} left`);
  } else if (window.limit !== undefined) {
    parts.push(`limit ${window.limit.toLocaleString("en-US")}`);
  }
  if (window.resetAt) {
    const resetMs = Date.parse(window.resetAt);
    parts.push(
      Number.isFinite(resetMs) && resetMs > nowMs
        ? `resets ${localTime(window.resetAt)} (in ${formatRateLimitDuration(resetMs - nowMs)})`
        : `reset at ${localTime(window.resetAt)} (passed; the next hub read shows current values)`,
    );
  } else if (window.reset !== undefined) {
    parts.push(`resets "${window.reset}"`);
  }
  return `${describeRateLimitWindow(window.name)}: ${parts.length > 0 ? parts.join(" · ") : "reported"}`;
}

function accountStatus(account: CliProxyHubAccount): string {
  const flags = [
    account.stale ? "stale" : "",
    account.status,
    account.disabled ? "disabled" : "",
    account.unavailable ? "unavailable" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return flags;
}

function HubAccount({ account, nowMs }: { account: CliProxyHubAccount; nowMs: number }) {
  const status = accountStatus(account);
  return (
    <li
      className="space-y-0.5 rounded-md border border-border p-3"
      data-cliproxy-hub-account={account.authIndex}
    >
      <p className="text-ui-base font-medium text-foreground break-all">
        {account.name} · {account.provider}
        {status ? ` · ${status}` : ""}
      </p>
      {account.observedAt ? (
        <p className="text-ui-xs text-foreground-subtlest">
          Reported {localTime(account.observedAt)}
        </p>
      ) : null}
      {account.windows.map((window) => (
        <p key={window.name} className="text-ui-sm text-foreground-subtle break-all">
          {formatCliProxyHubWindow(window, nowMs)}
        </p>
      ))}
      {account.note ? (
        <p className="text-ui-sm text-foreground-subtle" data-cliproxy-hub-account-note="">
          {account.note}
        </p>
      ) : null}
    </li>
  );
}

export function CliProxyHubLimitsSection() {
  const services = useServices();
  const systemService = services.systemService;
  const available =
    typeof systemService.getCliProxyHubSettings === "function" &&
    typeof systemService.readCliProxyHubLimits === "function";
  const [settings, setSettings] = useState<CliProxyHubSettingsView | null>(null);
  const [state, setState] = useState<HubState>({
    configured: false,
    snapshot: null,
    problem: null,
    loading: false,
  });
  const versionRef = useRef(0);

  useEffect(() => {
    if (!available) return;
    let active = true;
    void systemService.getCliProxyHubSettings!()
      .then((view) => {
        if (!active) return;
        setSettings(view);
        setState((current) => ({ ...current, configured: view.enabled && Boolean(view.url) }));
        if (view.enabled && view.url && !view.hasManagementKey) {
          setState((current) => ({
            ...current,
            problem: "Enter the hub management key in Settings → Secrets before connecting.",
          }));
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        logger.warn("[cliproxy-hub] reading settings failed", messageForError(error));
        setState((current) => ({ ...current, problem: messageForError(error) }));
      });
    return () => {
      active = false;
    };
  }, [available, systemService]);

  const refresh = useCallback(async () => {
    if (!available || state.loading) return;
    const version = versionRef.current + 1;
    versionRef.current = version;
    setState((current) => ({ ...current, loading: true, problem: null }));
    try {
      const latest = await systemService.getCliProxyHubSettings!();
      if (versionRef.current !== version) return;
      setSettings(latest);
      setState((current) => ({ ...current, configured: latest.enabled && Boolean(latest.url),
        snapshot: latest.enabled && current.snapshot?.hubUrl === latest.url ? current.snapshot : null }));
      const result = await systemService.readCliProxyHubLimits!();
      if (versionRef.current !== version) return;
      if (result.status === "ok") {
        setState((current) => {
          const previous =
            current.snapshot?.hubUrl === result.snapshot.hubUrl
              ? new Map(current.snapshot.accounts.map((account) => [account.authIndex, account]))
              : new Map<string, CliProxyHubAccount>();
          const accounts = result.snapshot.accounts.map((account) => {
            const prior = previous.get(account.authIndex);
            if (!account.quotaReadFailed || !prior?.windows.length) return account;
            const windows = new Map(prior.windows.map((window) => [window.name, window]));
            for (const window of account.windows) windows.set(window.name, window);
            return {
              ...account,
              windows: [...windows.values()],
              stale: true,
              note: `${account.note ?? "Quota read failed."} Retained windows from the last successful read may be stale.`,
            };
          });
          return {
            configured: true,
            snapshot: { ...result.snapshot, accounts },
            problem: null,
            loading: false,
          };
        });
      } else {
        const problem =
          result.status === "disabled"
            ? "The hub is turned off in Settings → Secrets."
            : result.status === "not-configured"
              ? result.problem
              : result.problem;
        setState((current) => ({ ...current, problem, loading: false,
          snapshot: result.status === "failed" && result.configurationUrl && current.snapshot?.hubUrl === result.configurationUrl ? current.snapshot : null }));
      }
    } catch (error) {
      if (versionRef.current === version) {
        setState((current) => ({ ...current, snapshot: null, problem: messageForError(error), loading: false }));
      }
    }
  }, [available, systemService, state.loading]);

  if (!available) return null;
  if (!settings)
    return state.problem ? (
      <p role="alert" className="text-ui-base text-destructive">
        {state.problem}
      </p>
    ) : null;
  if (!settings.enabled && !state.snapshot) return null;

  const nowMs = Date.now();
  const stale = state.snapshot !== null && state.problem !== null;
  const accounts = state.snapshot?.accounts ?? [];
  return (
    <section
      className="space-y-2 border-t border-border pt-3"
      data-testid="cliproxy-hub-limits-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-ui-base font-medium text-foreground">CLIProxyAPI hub</h3>
          <p className="text-ui-xs text-foreground-subtlest">
            Read-only values reported by your hub; not Orvlet billing or an entitlement.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={
            state.loading || !settings.enabled || !settings.url || !settings.hasManagementKey
          }
          data-testid="cliproxy-hub-limits-refresh"
          onClick={() => void refresh()}
        >
          {state.loading ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
          )}
          {state.snapshot ? "Refresh hub limits" : "Connect"}
        </Button>
      </div>
      {state.snapshot ? (
        <p className="text-ui-xs text-foreground-subtlest" data-testid="cliproxy-hub-limits-source">
          {state.snapshot.hubUrl} · read {localTime(state.snapshot.readAt)} · {accounts.length}{" "}
          account{accounts.length === 1 ? "" : "s"}
        </p>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          Not connected yet. Connect to read the hub.
        </p>
      )}
      {state.snapshot?.incomplete ? (
        <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="cliproxy-hub-limits-incomplete">
          Hub read incomplete: {state.snapshot.incomplete.reason === "deadline" ? "overall time limit reached" : "account limit reached"}.
          {" "}{state.snapshot.incomplete.omittedAccounts} accounts omitted. No further account requests were started.
        </p>
      ) : null}
      {state.problem ? (
        <p
          className="text-ui-base text-destructive"
          role="alert"
          data-testid="cliproxy-hub-limits-problem"
        >
          {state.problem}
          {stale ? " The values below are from the last successful read and may be stale." : ""}
        </p>
      ) : null}
      {state.snapshot && accounts.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="cliproxy-hub-limits-empty">
          The hub reported no accounts.
        </p>
      ) : null}
      {accounts.length > 0 ? (
        <ul
          className="max-h-[40vh] space-y-2 overflow-auto"
          data-testid="cliproxy-hub-limits-accounts"
        >
          {accounts.map((account) => (
            <HubAccount key={account.authIndex} account={account} nowMs={nowMs} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
