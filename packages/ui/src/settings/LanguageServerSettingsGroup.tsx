// Settings → Appearance → Language servers (specs/lsp.md, "Language server manager"): the servers
// this Mac has, explicit install/update of built-ins with the command shown, version checks, and
// turning a server off in the user lsp.json. Nothing runs without a button press.
import { useCallback, useEffect, useState } from "react";
import {
  languageServerInstallResultSchema,
  languageServerListingSchema,
  languageServerVersionResultSchema,
  type LanguageServerEntry,
  type LanguageServerInstallResult,
  type LanguageServerListing,
} from "@orvlet/shared/language-servers";
import { LoaderIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Card, CardContent } from "@/components/ui/card.js";
import { Switch } from "@/components/ui/switch.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type RowMessage = { tone: "info" | "error"; text: string; output?: string };

function ServerRow({
  entry,
  busy,
  message,
  onInstall,
  onVersion,
  onToggle,
  onRestart,
}: {
  entry: LanguageServerEntry;
  busy: boolean;
  message: RowMessage | undefined;
  onInstall(action: "install" | "update"): void;
  onVersion(): void;
  onToggle(enabled: boolean): void;
  onRestart(): void;
}) {
  const installed = entry.executable !== null;
  const status = entry.disabled
    ? "Off"
    : installed
      ? entry.running > 0
        ? `Running for ${entry.running} ${entry.running === 1 ? "editor" : "editors"}`
        : "Installed"
      : "Not installed";
  const hasActions =
    (!installed && Boolean(entry.installCommand)) || installed || entry.blocked || entry.running > 0;
  return (
    // The row itself owns the padding, so every switch sits at the same inset as the rest of Settings.
    <div className="border-t border-border first:border-t-0" data-testid={`language-server-${entry.name}`}>
      <SettingsRow
        label={entry.name}
        description={`${entry.extensions.join(" ") || "no extensions"} · ${status}${entry.source === "user" ? " · from lsp.json" : ""}`}
        control={
          <Switch
            checked={!entry.disabled}
            aria-label={`Use ${entry.name}`}
            disabled={busy}
            onCheckedChange={(checked) => onToggle(checked)}
            data-testid={`language-server-toggle-${entry.name}`}
          />
        }
        detail={
          <div className="flex min-w-0 flex-col gap-2 text-ui-sm text-foreground-subtle">
            {entry.executable ? (
              <code className="block min-w-0 truncate font-mono text-ui-sm" title={entry.executable}>
                {entry.executable}
              </code>
            ) : null}
            {!installed && !entry.installCommand && entry.installHint ? <span>{entry.installHint}.</span> : null}
            {hasActions ? (
              <div className="flex flex-wrap items-center gap-2">
                {!installed && entry.installCommand ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => onInstall("install")} data-testid={`language-server-install-${entry.name}`}>
                    Install…
                  </Button>
                ) : null}
                {installed && entry.updateCommand ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => onInstall("update")}>
                    Update…
                  </Button>
                ) : null}
                {installed ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={onVersion}>
                    Check version
                  </Button>
                ) : null}
                {entry.blocked || entry.running > 0 ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={onRestart}>
                    {entry.blocked ? "Try again" : "Restart"}
                  </Button>
                ) : null}
                {busy ? <LoaderIcon className="size-3 animate-spin" aria-hidden /> : null}
              </div>
            ) : null}
            {entry.lastError ? <p className="text-ui-sm text-destructive">{entry.lastError}</p> : null}
            {message ? (
              <div className={message.tone === "error" ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground-subtle"} role="status">
                {message.text}
                {message.output ? (
                  <pre className="mt-1 max-h-40 overflow-auto rounded-md bg-surface p-2 font-mono text-ui-sm text-foreground-subtle">{message.output}</pre>
                ) : null}
              </div>
            ) : null}
          </div>
        }
      />
    </div>
  );
}

export function LanguageServerSettingsGroup() {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.languageServerService ?? null;
  const confirm = useConfirmDialog();
  const [listing, setListing] = useState<LanguageServerListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, RowMessage>>({});

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const parsed = languageServerListingSchema.safeParse(await service.listServers({}));
      if (!parsed.success) throw new Error("The Local Host sent an invalid server list.");
      setListing(parsed.data);
      setError(null);
    } catch (caught) {
      setError(getErrorMessage(caught));
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (name: string, action: () => Promise<RowMessage | null>) => {
    setBusy(name);
    try {
      const message = await action();
      setMessages((current) => {
        const next = { ...current };
        if (message) next[name] = message;
        else delete next[name];
        return next;
      });
    } catch (caught) {
      setMessages((current) => ({ ...current, [name]: { tone: "error", text: getErrorMessage(caught) } }));
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  const install = (entry: LanguageServerEntry, action: "install" | "update") =>
    void (async () => {
      const command = action === "install" ? entry.installCommand : entry.updateCommand;
      if (!service || !command) return;
      const confirmed = await confirm({
        title: `${action === "install" ? "Install" : "Update"} ${entry.name}?`,
        description: `Orvlet runs this command now, with your account's environment: ${command}. It downloads the server from the package manager's registry.`,
        confirmLabel: action === "install" ? "Install" : "Update",
      });
      if (!confirmed) return;
      await run(entry.name, async () => {
        const parsed = languageServerInstallResultSchema.safeParse(await service.installServer({ name: entry.name, action }));
        if (!parsed.success) throw new Error("The Local Host sent an invalid result.");
        const result: LanguageServerInstallResult = parsed.data;
        return result.ok
          ? { tone: "info", text: `${result.command} finished.`, output: result.output.trim() || undefined }
          : { tone: "error", text: result.message ?? `${result.command} failed.`, output: result.output.trim() || undefined };
      });
    })();

  if (!service) return null;
  return (
    <div className="min-w-0 space-y-3" data-testid="language-server-settings">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id="file-editor-language-servers" tabIndex={-1} className="text-ui-lg font-semibold text-foreground">
            Language servers
          </h3>
          <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
            Completion, hover, go to definition, rename, code actions and problems in the file editor come from language servers
            installed on this Mac. Orvlet never downloads one unless you press Install. Turning a server off also removes it from
            the agent's language tools.
          </p>
          {listing ? (
            <p className="mt-1 break-all text-ui-sm text-foreground-subtlest">
              Configuration file: <span className="font-mono">{listing.userConfigPath}</span>
            </p>
          ) : null}
        </div>
        <Button size="icon-sm" variant="ghost" aria-label="Refresh language servers" onClick={() => void refresh()}>
          <RefreshCwIcon />
        </Button>
      </div>
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      <Card className="border border-border bg-card py-0 shadow-none">
        <CardContent className="space-y-0 px-0">
          {listing?.servers.map((entry) => (
            <ServerRow
              key={entry.name}
              entry={entry}
              busy={busy === entry.name}
              message={messages[entry.name]}
              onInstall={(action) => install(entry, action)}
              onVersion={() =>
                void run(entry.name, async () => {
                  const parsed = languageServerVersionResultSchema.safeParse(await service.checkVersion({ name: entry.name }));
                  if (!parsed.success) throw new Error("The Local Host sent an invalid result.");
                  return parsed.data.version ? { tone: "info", text: parsed.data.version } : { tone: "error", text: parsed.data.message ?? "No version." };
                })
              }
              onToggle={(enabled) =>
                void run(entry.name, async () => {
                  await service.setServerEnabled({ name: entry.name, enabled });
                  return null;
                })
              }
              onRestart={() =>
                void run(entry.name, async () => {
                  await service.restartServer({ name: entry.name });
                  return { tone: "info", text: "Stopped. Editors start it again when a file is opened." };
                })
              }
            />
          ))}
        </CardContent>
      </Card>
      {listing && listing.warnings.length > 0 ? (
        <ul className="list-disc pl-5 text-ui-sm text-foreground-subtle">
          {listing.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
