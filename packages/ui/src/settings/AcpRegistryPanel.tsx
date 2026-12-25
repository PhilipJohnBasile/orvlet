/**
 * Settings → Coding agents → ACP Registry (specs/external-agents.md, "ACP Registry"). The list is
 * loaded only when the user presses Refresh registry; Add asks for a confirmed download first.
 */
import { useState } from "react";
import type { AcpRegistry, AcpRegistryAgent } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { ExternalAgentCatalogState } from "@/external-agents/useExternalAgentCatalog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

function matches(agent: AcpRegistryAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [agent.name, agent.id, agent.description ?? ""].some((field) => field.toLowerCase().includes(needle));
}

function platformKey(): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform.toLowerCase();
  const os = platform.includes("mac") ? "darwin" : platform.includes("win") ? "windows" : "linux";
  return os;
}

/** Whether the registry lists any download for this operating system (the service decides for real). */
function listsDownload(agent: AcpRegistryAgent): boolean {
  const os = platformKey();
  const binary = Object.keys(agent.distribution.binary ?? {}).some((key) => key.startsWith(os));
  return binary || Boolean(agent.distribution.npx);
}

export function AcpRegistryPanel({
  catalog,
  busy,
  run,
  installedIds,
}: {
  catalog: ExternalAgentCatalogState;
  busy: boolean;
  run: (action: () => Promise<void>, done: string) => Promise<void>;
  installedIds: ReadonlySet<string>;
}) {
  const { intl } = useOrvletIntl();
  const [registry, setRegistry] = useState<AcpRegistry | null>(null);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<AcpRegistryAgent | null>(null);

  const refresh = () =>
    void run(async () => {
      setRegistry(await catalog.fetchRegistry());
    }, intl.formatMessage({ id: "settings.codingAgents.registry.refresh" }));

  const visible = registry?.agents.filter((agent) => matches(agent, query)) ?? [];
  const license = (agent: AcpRegistryAgent) =>
    agent.license ?? intl.formatMessage({ id: "settings.codingAgents.registry.licenseUnknown" });

  return (
    <SettingsSubsection title={intl.formatMessage({ id: "settings.codingAgents.registry.title" })}>
      <div className="space-y-3 px-4 py-3" data-testid="settings-acp-registry">
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.codingAgents.registry.description" })}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={refresh}
            data-testid="settings-acp-registry-refresh"
          >
            {intl.formatMessage({ id: "settings.codingAgents.registry.refresh" })}
          </Button>
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={intl.formatMessage({ id: "settings.codingAgents.registry.search" })}
            aria-label={intl.formatMessage({ id: "settings.codingAgents.registry.search" })}
            className="max-w-64"
            data-testid="settings-acp-registry-search"
          />
        </div>
        {!registry ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="settings-acp-registry-empty">
            {intl.formatMessage({ id: "settings.codingAgents.registry.empty" })}
          </p>
        ) : visible.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.codingAgents.registry.noMatch" })}
          </p>
        ) : (
          <ul>
            {visible.map((agent) => (
              <li
                key={agent.id}
                className="flex min-w-0 items-start justify-between gap-3 border-t border-border py-3 first:border-t-0"
                data-testid={`settings-acp-registry-agent-${agent.id}`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-ui-base font-medium text-foreground">{agent.name}</span>
                    <Badge variant="outline">
                      {intl.formatMessage({ id: "settings.codingAgents.registry.thirdParty" })}
                    </Badge>
                  </div>
                  {agent.description ? (
                    <p className="text-ui-sm text-foreground-subtle">{agent.description}</p>
                  ) : null}
                  <p className="font-mono text-ui-sm text-foreground-subtle">
                    {agent.id} · {agent.version ?? "—"} · {license(agent)}
                  </p>
                  {!listsDownload(agent) ? (
                    <p className="text-ui-sm text-foreground-subtle">
                      {intl.formatMessage(
                        { id: "settings.codingAgents.registry.notInstallable" },
                        { reason: "no download for this computer" },
                      )}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || installedIds.has(agent.id) || !listsDownload(agent)}
                  onClick={() => setPending(agent)}
                  data-testid={`settings-acp-registry-add-${agent.id}`}
                >
                  {intl.formatMessage({
                    id: installedIds.has(agent.id)
                      ? "settings.codingAgents.registry.added"
                      : "settings.codingAgents.registry.add",
                  })}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {pending && registry ? (
          <div
            role="alertdialog"
            aria-label={intl.formatMessage({ id: "settings.codingAgents.registry.confirmTitle" }, { name: pending.name })}
            className="space-y-2 rounded-md border border-border p-3"
            data-testid="settings-acp-registry-confirm"
          >
            <p className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "settings.codingAgents.registry.confirmTitle" }, { name: pending.name })}
            </p>
            <p className="break-words text-ui-sm text-foreground-subtle select-text">
              {intl.formatMessage(
                { id: "settings.codingAgents.registry.confirmBody" },
                {
                  id: pending.id,
                  version: pending.version ?? "—",
                  license: license(pending),
                  source: registry.source,
                },
              )}
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => {
                  const target = pending;
                  setPending(null);
                  void run(
                    () => catalog.installRegistryAgent(target.id),
                    intl.formatMessage({ id: "settings.codingAgents.registry.installed" }, { name: target.name }),
                  );
                }}
                data-testid="settings-acp-registry-confirm-download"
              >
                {intl.formatMessage({ id: "settings.codingAgents.registry.confirm" })}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setPending(null)}>
                {intl.formatMessage({ id: "settings.codingAgents.registry.cancel" })}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
