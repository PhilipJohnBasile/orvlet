// Settings → Secrets → CLIProxyAPI hub (row 3120; specs/cliproxy-hub-row3120.md). The URL and
// enable switch are local; the management key goes to the Host credential store and is never
// shown. Saving or opening the section contacts nothing. Connect is the one manual read.
import { useCallback, useEffect, useState } from "react";
import type { CliProxyHubReadResult, CliProxyHubSettingsView } from "@orvlet/shared/cliproxy-hub";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readProblem(result: CliProxyHubReadResult): string | null {
  if (result.status === "ok") return null;
  if (result.status === "disabled") return "The hub is turned off.";
  return result.problem;
}

/** The one-line result of a manual Connect. */
export function describeCliProxyHubRead(result: CliProxyHubReadResult): string {
  if (result.status === "ok") {
    const accounts = result.snapshot.accounts.length;
    const windows = result.snapshot.accounts.reduce(
      (total, account) => total + account.windows.length,
      0,
    );
    const incomplete = result.snapshot.incomplete
      ? ` Read incomplete (${result.snapshot.incomplete.reason}); ${result.snapshot.incomplete.omittedAccounts} accounts omitted.`
      : "";
    return `Connected to ${result.snapshot.hubUrl}: ${accounts} account${accounts === 1 ? "" : "s"}, ${windows} reported window${windows === 1 ? "" : "s"}.${incomplete}`;
  }
  return readProblem(result) ?? "The hub could not be read.";
}

export function CliProxyHubSettings() {
  const services = useServices();
  const systemService = services.systemService;
  const available =
    typeof systemService.getCliProxyHubSettings === "function" &&
    typeof systemService.saveCliProxyHubSettings === "function" &&
    typeof systemService.removeCliProxyHubSettings === "function" &&
    typeof systemService.readCliProxyHubLimits === "function";
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [hasManagementKey, setHasManagementKey] = useState(false);
  const [settingsPath, setSettingsPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const applyView = useCallback((view: CliProxyHubSettingsView) => {
    setEnabled(view.enabled);
    setUrl(view.url);
    setHasManagementKey(view.hasManagementKey);
    setSettingsPath(view.settingsPath);
    setKeyDraft("");
  }, []);

  useEffect(() => {
    if (!available) {
      setLoading(false);
      return;
    }
    let active = true;
    void systemService.getCliProxyHubSettings!()
      .then((view) => {
        if (active) applyView(view);
      })
      .catch((error: unknown) => {
        if (!active) return;
        logger.warn("[cliproxy-hub] reading settings failed", messageForError(error));
        setProblem(messageForError(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applyView, available, systemService]);

  if (!available) return null;

  const save = async (): Promise<CliProxyHubSettingsView | null> => {
    setBusy(true);
    setProblem(null);
    setStatus(null);
    try {
      const view = await systemService.saveCliProxyHubSettings!({
        enabled,
        url,
        ...(keyDraft.trim() ? { managementKey: keyDraft.trim() } : {}),
      });
      applyView(view);
      setStatus("Saved.");
      return view;
    } catch (error) {
      setProblem(messageForError(error));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    const saved = await save();
    if (!saved) return;
    if (!saved.enabled) {
      setProblem("Turn on the hub before connecting.");
      return;
    }
    setBusy(true);
    setProblem(null);
    setStatus(null);
    try {
      const result = await systemService.readCliProxyHubLimits!();
      if (result.status === "ok") setStatus(describeCliProxyHubRead(result));
      else setProblem(readProblem(result));
    } catch (error) {
      setProblem(messageForError(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setProblem(null);
    setStatus(null);
    try {
      const view = await systemService.removeCliProxyHubSettings!();
      applyView(view);
      setStatus("Removed the hub and its saved management key.");
    } catch (error) {
      setProblem(messageForError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="CLIProxyAPI hub"
      level="h3"
      description="Show the accounts and usage windows a CLIProxyAPI hub you run reports. Read-only: Orvlet never resets or redeems a credit, and these values are not Orvlet billing or an entitlement."
    >
      <SwitchRow
        label="Use a CLIProxyAPI hub"
        description="Off by default. Orvlet contacts the hub only when you choose Connect or Refresh hub limits in the limits view."
        checked={enabled}
        disabled={busy || loading}
        testId="settings-cliproxy-hub-enabled"
        onChange={setEnabled}
      />
      <SettingsRow
        label="Hub URL"
        description="The http:// or https:// base URL of your CLIProxyAPI instance. The v8 management API path is added automatically."
        controlLayout="stacked"
        control={
          <Input
            size="lg"
            value={url}
            aria-label="CLIProxyAPI hub URL"
            placeholder="http://127.0.0.1:8317"
            disabled={busy || loading}
            data-testid="settings-cliproxy-hub-url"
            onChange={(event) => setUrl(event.currentTarget.value)}
          />
        }
      />
      <SettingsRow
        label="Management key"
        description={
          hasManagementKey
            ? "A management key is saved in the Host credential store. Enter a new key only to replace it; the saved key is never shown."
            : "The management key is stored in the Host credential store, never in the settings file. Required to enable and connect."
        }
        controlLayout="stacked"
        control={
          <Input
            size="lg"
            type="password"
            autoComplete="off"
            value={keyDraft}
            aria-label="CLIProxyAPI management key"
            placeholder={hasManagementKey ? "Saved (not shown)" : "Management key"}
            disabled={busy || loading}
            data-testid="settings-cliproxy-hub-key"
            onChange={(event) => setKeyDraft(event.currentTarget.value)}
          />
        }
      />
      <div className="flex flex-wrap items-center gap-2 border-t border-border py-3">
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || loading}
          data-testid="settings-cliproxy-hub-save"
          onClick={() => void save()}
        >
          Save
        </Button>
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || loading || !enabled}
          data-testid="settings-cliproxy-hub-connect"
          onClick={() => void connect()}
        >
          Connect
        </Button>
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || loading}
          data-testid="settings-cliproxy-hub-remove"
          onClick={() => void remove()}
        >
          Remove
        </Button>
      </div>
      {status ? (
        <p
          className="pb-3 text-ui-base text-foreground-subtle"
          role="status"
          data-testid="settings-cliproxy-hub-status"
        >
          {status}
        </p>
      ) : null}
      {problem ? (
        <p
          className="pb-3 text-ui-base text-destructive"
          role="alert"
          data-testid="settings-cliproxy-hub-problem"
        >
          {problem}
        </p>
      ) : null}
      {settingsPath ? (
        <p className="break-all pb-3 font-mono text-ui-xs text-foreground-subtlest">
          Settings file: {settingsPath}
        </p>
      ) : null}
      <p className="border-t border-border py-3 text-ui-sm text-foreground-subtle">
        The limits view shows each account's reported windows with the hub's own observation time. A
        failed refresh keeps the last successful values marked stale.
      </p>
    </SettingsSubsection>
  );
}
