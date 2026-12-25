// OpenCode's existing HTTP server card (row 3114; specs/external-agents.md, "OpenCode's existing
// server"). Nothing is requested until the user saves, tests or refreshes; the password is write-only
// and is never read back from the Host.
import { useEffect, useState } from "react";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import {
  classifyOpenCodeServerVersion,
  validateOpenCodeServerUrl,
  type OpenCodeServerCatalog,
  type OpenCodeServerStatus,
  type OpenCodeServerView,
} from "@orvlet/shared/opencode-server";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

function listPreview(values: readonly string[], limit = 40): { shown: string[]; more: number } {
  return { shown: values.slice(0, limit), more: Math.max(0, values.length - limit) };
}

function supportKey(support: OpenCodeServerStatus["support"]): string {
  switch (support) {
    case "supported":
      return "settings.codingAgents.openCode.supported";
    case "limited":
      return "settings.codingAgents.openCode.limited";
    case "unsupported":
      return "settings.codingAgents.openCode.unsupported";
    default:
      return "settings.codingAgents.openCode.unchecked";
  }
}

export function OpenCodeServerPanel({
  agent,
  busy,
  onSave,
  onTest,
  onRefresh,
  onRemove,
}: {
  agent: ExternalAgentListItem;
  busy: boolean;
  onSave: (input: { id: string; url: string; password?: string }) => Promise<OpenCodeServerView>;
  onTest: (id: string) => Promise<OpenCodeServerView>;
  onRefresh: (id: string) => Promise<OpenCodeServerView>;
  onRemove: (id: string) => Promise<OpenCodeServerView>;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const server = agent.openCodeServer;
  const [url, setUrl] = useState(server?.url ?? "");
  const [password, setPassword] = useState("");
  const [catalog, setCatalog] = useState<OpenCodeServerCatalog | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (server?.url) setUrl(server.url);
  }, [server?.url]);
  const check = validateOpenCodeServerUrl(url);
  const status = server ?? {
    configured: false,
    hasPassword: false,
    support: "unverified" as const,
    message: "",
    planAgent: "plan" as const,
    defaultAgent: "build" as const,
  };
  const version = status.version ? classifyOpenCodeServerVersion(status.version) : undefined;
  const disabled = busy || working;

  const run = async (action: () => Promise<OpenCodeServerView>, after?: (view: OpenCodeServerView) => void) => {
    setError(null);
    setRefreshError(null);
    setWorking(true);
    try {
      const view = await action();
      setCatalog(view.catalog);
      if (view.refreshError) setRefreshError(view.refreshError);
      after?.(view);
      return view;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return undefined;
    } finally {
      setWorking(false);
    }
  };

  const save = () =>
    void run(
      () =>
        onSave({
          id: agent.id,
          url,
          ...(password === "" ? {} : { password }),
        }),
      () => setPassword(""),
    );
  const test = () => void run(() => onTest(agent.id));
  const refresh = () => void run(() => onRefresh(agent.id));
  const remove = () => void run(() => onRemove(agent.id), () => setPassword(""));
  const removePassword = () =>
    void run(() => onSave({ id: agent.id, url: status.url ?? url, password: "" }), () => setPassword(""));

  const modelIds = catalog?.models.map((model) => `${model.providerId}/${model.id}`) ?? [];
  const modelPreview = listPreview(modelIds);
  const commandPreview = listPreview(catalog?.commands.map((command) => command.name) ?? []);
  const skillPreview = listPreview(catalog?.skills.map((skill) => skill.name) ?? []);
  const agentPreview = listPreview(catalog?.agents.map((entry) => entry.id) ?? []);

  return (
    <div className="mt-2 space-y-2 rounded-md border border-border p-3" data-testid="settings-opencode-server">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm font-medium text-foreground">
          {t("settings.codingAgents.openCode.title")}
        </span>
        <Badge variant={status.configured ? "secondary" : "outline"}>
          {t(status.configured ? "settings.codingAgents.openCode.configured" : "settings.codingAgents.openCode.notConfigured")}
        </Badge>
        <Badge variant={status.support === "unsupported" ? "destructive" : "outline"}>
          {t(supportKey(status.support))}
        </Badge>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        {t("settings.codingAgents.openCode.description")}
      </p>
      <div className="space-y-1">
        <label className="text-ui-sm text-foreground-subtle" htmlFor={`opencode-server-url-${agent.id}`}>
          {t("settings.codingAgents.openCode.url")}
        </label>
        <Input
          id={`opencode-server-url-${agent.id}`}
          value={url}
          disabled={disabled}
          placeholder="http://127.0.0.1:4096"
          spellCheck={false}
          autoComplete="off"
          data-testid="settings-opencode-server-url"
          onChange={(event) => setUrl(event.target.value)}
        />
      </div>
      <div className="space-y-1">
        <label className="text-ui-sm text-foreground-subtle" htmlFor={`opencode-server-password-${agent.id}`}>
          {t("settings.codingAgents.openCode.password")}
        </label>
        <Input
          id={`opencode-server-password-${agent.id}`}
          type="password"
          value={password}
          disabled={disabled}
          placeholder={
            status.hasPassword
              ? t("settings.codingAgents.openCode.passwordSaved")
              : t("settings.codingAgents.openCode.passwordOptional")
          }
          autoComplete="new-password"
          data-testid="settings-opencode-server-password"
          onChange={(event) => setPassword(event.target.value)}
        />
        <p className="text-ui-xs text-foreground-subtle">
          {t("settings.codingAgents.openCode.passwordHint")}
        </p>
      </div>
      {!check.ok && url.trim() ? (
        <p className="text-ui-sm text-destructive" data-testid="settings-opencode-server-url-error">
          {check.message}
        </p>
      ) : null}
      {check.ok && check.insecureTransport ? (
        <p className="text-ui-sm text-warning" data-testid="settings-opencode-server-insecure">
          {t("settings.codingAgents.openCode.insecure")}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled || !check.ok} onClick={save} data-testid="settings-opencode-server-save">
          {t("settings.codingAgents.openCode.save")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || !status.configured}
          onClick={test}
          data-testid="settings-opencode-server-test"
        >
          {t("settings.codingAgents.openCode.test")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || !status.configured || status.support === "unsupported"}
          onClick={refresh}
          data-testid="settings-opencode-server-refresh"
        >
          {t("settings.codingAgents.openCode.refresh")}
        </Button>
        {status.hasPassword ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={removePassword}
            data-testid="settings-opencode-server-remove-password"
          >
            {t("settings.codingAgents.openCode.removePassword")}
          </Button>
        ) : null}
        {status.configured ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            onClick={remove}
            data-testid="settings-opencode-server-remove"
          >
            {t("settings.codingAgents.openCode.remove")}
          </Button>
        ) : null}
      </div>
      <p
        className={status.support === "unsupported" ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground-subtle"}
        data-testid="settings-opencode-server-status"
      >
        {version?.message ?? status.message}
      </p>
      {status.checkedAt ? (
        <p className="text-ui-xs text-foreground-subtle">
          {t("settings.codingAgents.openCode.checkedAt", { time: status.checkedAt })}
        </p>
      ) : null}
      <p className="text-ui-sm text-foreground-subtle">
        {t("settings.codingAgents.openCode.planAgent", {
          plan: status.planAgent,
          build: status.defaultAgent,
        })}
      </p>
      {error ? (
        <p className="text-ui-sm text-destructive" data-testid="settings-opencode-server-error">
          {error}
        </p>
      ) : null}
      {refreshError ? (
        <p className="text-ui-sm text-warning" data-testid="settings-opencode-server-refresh-error">
          {t("settings.codingAgents.openCode.refreshFailed", { message: refreshError })}
        </p>
      ) : null}
      {catalog ? (
        <div className="space-y-1" data-testid="settings-opencode-server-catalog">
          <p className="text-ui-sm text-foreground-subtle">
            {t("settings.codingAgents.openCode.counts", {
              providers: catalog.providers,
              models: catalog.models.length,
              commands: catalog.commands.length,
              skills: catalog.skills.length,
              agents: catalog.agents.length,
            })}
          </p>
          {catalog.truncated ? (
            <p className="text-ui-xs text-foreground-subtle">{t("settings.codingAgents.openCode.truncated")}</p>
          ) : null}
          {!catalog.planAgentAvailable ? (
            <p className="text-ui-sm text-warning" data-testid="settings-opencode-server-plan-missing">
              {t("settings.codingAgents.openCode.planMissing")}
            </p>
          ) : null}
          <details>
            <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
              {t("settings.codingAgents.openCode.models", { count: catalog.models.length })}
            </summary>
            <ul className="mt-1 space-y-0.5 font-mono text-ui-xs text-foreground-subtle">
              {modelPreview.shown.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
              {modelPreview.more > 0 ? <li>+{modelPreview.more}</li> : null}
            </ul>
          </details>
          <details>
            <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
              {t("settings.codingAgents.openCode.commands", { count: catalog.commands.length })}
            </summary>
            <ul className="mt-1 space-y-0.5 font-mono text-ui-xs text-foreground-subtle">
              {commandPreview.shown.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
              {commandPreview.more > 0 ? <li>+{commandPreview.more}</li> : null}
            </ul>
          </details>
          <details>
            <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
              {t("settings.codingAgents.openCode.skills", { count: catalog.skills.length })}
            </summary>
            <ul className="mt-1 space-y-0.5 font-mono text-ui-xs text-foreground-subtle">
              {skillPreview.shown.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
              {skillPreview.more > 0 ? <li>+{skillPreview.more}</li> : null}
            </ul>
          </details>
          <details>
            <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
              {t("settings.codingAgents.openCode.agents", { count: catalog.agents.length })}
            </summary>
            <ul className="mt-1 space-y-0.5 font-mono text-ui-xs text-foreground-subtle">
              {agentPreview.shown.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
              {agentPreview.more > 0 ? <li>+{agentPreview.more}</li> : null}
            </ul>
          </details>
        </div>
      ) : null}
      <p className="text-ui-xs text-foreground-subtle">{t("settings.codingAgents.openCode.scope")}</p>
    </div>
  );
}
