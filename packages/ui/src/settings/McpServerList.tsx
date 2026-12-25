import {
  TID_MCP_OPEN_AUTHORIZATION_BUTTON,
  TID_MCP_SERVER_ROW,
  testId,
  type McpServerStatus,
  type OrvletMcpServer,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { settingsResourceRowInteraction } from "@/settings/settingsResourceRowInteraction.js";
import { SettingsScopeBadge } from "@/settings/SettingsScopeBadge.js";
import {
  McpFailurePresentation,
  resolveMcpFailureMessageId,
} from "@/settings/McpFailurePresentation.js";
import { SettingsResourceList } from "@/settings/SettingsResourceGroup.js";
import { canAllowMcpSignIn } from "@/settings/mcpSettingsShared.js";
import { canFixMcpServerWithAgent, canRestartMcpServer } from "@/settings/mcpFixWithAgent.js";
import { CircleIcon, Cable, Loader2Icon, ExternalLink, LogOut, Plus, RotateCw, ScanSearch, ShieldCheck, Wrench } from "lucide-react";

export function McpStatusDot({
  status,
  attention = false,
  disabled = false,
  reason,
}: {
  status?: McpServerStatus;
  attention?: boolean;
  disabled?: boolean;
  reason: string;
}) {
  const color = disabled
    ? "text-foreground-subtlest"
    : status === "connected"
      ? "text-green-500"
      : status === "connecting"
        ? "text-yellow-500"
        : status === "error"
          ? "text-red-500"
          : attention
            ? "text-yellow-500"
            : "text-foreground-subtlest";

  const icon =
    !disabled && status === "connecting" ? (
      <Loader2Icon className={`size-3 shrink-0 animate-spin ${color}`} aria-hidden="true" />
    ) : (
      <CircleIcon className={`size-2.5 shrink-0 fill-current ${color}`} aria-hidden="true" />
    );

  return (
    <ControlHintTooltip title={reason} className="max-w-64">
      <span className="inline-flex cursor-help items-center">{icon}</span>
    </ControlHintTooltip>
  );
}

function ScopeBadge({ scope }: { scope?: string }) {
  const normalizedScope = scope === "workspace" ? "workspace" : "user";
  return <SettingsScopeBadge scope={normalizedScope} includeMcpTestAttribute />;
}

function McpServerItem({
  server,
  onEdit,
  onToggle,
  onOpenAuthorization,
  onInspect,
  onSignOut,
  onAllowSignIn,
  onFixWithAgent,
  onRestart,
  hideMetadata,
  blockedReason,
}: {
  server: OrvletMcpServer;
  /** Retry a failed server without editing it (row 2504). */
  onRestart?: (server: OrvletMcpServer) => void;
  /** A new task to diagnose a failed server (specs/mcp-fix-with-agent.md); prefilled, unsent. */
  onFixWithAgent?: (server: OrvletMcpServer) => void;
  onEdit: (server: OrvletMcpServer) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onOpenAuthorization?: (server: OrvletMcpServer) => void;
  onInspect?: (server: OrvletMcpServer) => void;
  /** Sign out of an HTTP/SSE server (specs/mcp-oauth-storage.md); shown for URL servers. */
  onSignOut?: (server: OrvletMcpServer) => void;
  /** Allow the OAuth sign-in a server asks for (specs/mcp-oauth-storage.md, "Sign-in consent"). */
  onAllowSignIn?: (server: OrvletMcpServer) => void;
  hideMetadata: boolean;
  /** Why the extension allowlist blocks this server (specs/extension-allowlist.md). */
  blockedReason?: string;
}) {
  const { intl } = useOrvletIntl();
  const typeLabel = server.config.command
    ? "stdio"
    : (server.config.type ?? (server.config.url ? "http" : "?"));
  const canEdit = !server.location || server.location.source === "orvlet";
  const canOpenAuthorization = Boolean(server.authorization?.authorizationUrl);
  const openAuthorizationLabel = intl.formatMessage({
    id: "settings.mcp.oauth.openAuthorization",
  });
  const statusReason = intl.formatMessage({
    id:
      server.status === "error"
        ? resolveMcpFailureMessageId(server.failureKind)
        : server.status === "connected"
          ? "settings.mcp.status.connectedReason"
          : server.status === "connecting"
            ? "settings.mcp.status.connectingReason"
            : server.status === "disconnected"
              ? "settings.mcp.status.disconnectedReason"
              : "settings.mcp.status.unknownReason",
  });

  const description = server.config.url
    ? `${typeLabel} · ${server.config.url}`
    : server.config.command
      ? `${typeLabel} · ${server.config.command} ${(server.config.args ?? []).join(" ")}`
      : typeLabel;

  return (
    <div
      className={`grid cursor-default grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors ${canEdit ? "hover:bg-hover" : ""}`}
      {...settingsResourceRowInteraction(canEdit ? () => onEdit(server) : undefined)}
      data-mcp-status={server.status ?? ""}
      data-mcp-tool-count={server.toolCount}
      data-testid={testId(TID_MCP_SERVER_ROW, server.name)}
    >
      <div
        className="relative flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-foreground-subtle"
        data-mcp-status-dot-placement="icon-corner"
      >
        <Cable className="size-4" aria-hidden="true" />
        <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-background">
          <McpStatusDot status={server.status} reason={statusReason} />
        </span>
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-ui-base font-medium text-foreground">{server.name}</span>
          {blockedReason ? (
            <span
              className="inline-flex rounded-md bg-surface px-1.5 py-0.5 text-ui-sm text-destructive ring-1 ring-border"
              title={blockedReason}
              data-testid={`mcp-allowlist-blocked-${server.name}`}
            >
              Blocked by allowlist
            </span>
          ) : null}
          {!hideMetadata ? <ScopeBadge scope={server.scope} /> : null}
          {!hideMetadata && typeof server.toolCount === "number" && (
            <span className="inline-flex rounded-md bg-surface px-1.5 py-0.5 text-ui-sm text-foreground-subtle ring-1 ring-border">
              {intl.formatMessage(
                { id: "settings.mcp.status.toolCount" },
                { count: String(server.toolCount) },
              )}
            </span>
          )}
        </div>
        <div className="mt-1 truncate text-ui-sm text-foreground-subtle">{description}</div>
        {blockedReason ? <div className="mt-1 text-ui-sm text-destructive">{blockedReason}</div> : null}
        {server.status === "error" ? (
          <McpFailurePresentation error={server.error} failureKind={server.failureKind} />
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {onRestart && canRestartMcpServer(server) ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Restart ${server.name}`}
            title="Try to start this server again"
            data-testid={`mcp-restart-${server.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onRestart(server);
            }}
          >
            <RotateCw className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Restart</span>
          </Button>
        ) : null}
        {onFixWithAgent && canFixMcpServerWithAgent(server) ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Fix ${server.name} with agent`}
            title="Open a new task to diagnose this server; nothing is sent until you send it"
            data-testid={`mcp-fix-with-agent-${server.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onFixWithAgent(server);
            }}
          >
            <Wrench className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Fix with agent</span>
          </Button>
        ) : null}
        {onAllowSignIn && canAllowMcpSignIn(server) ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Allow sign-in to ${server.name}`}
            title="Allow Orvlet to register a client and prepare an OAuth sign-in for this server"
            data-testid={`mcp-allow-sign-in-${server.name}`}
            onClick={(event) => {
              event.stopPropagation();
              onAllowSignIn(server);
            }}
          >
            <ShieldCheck className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Allow sign-in</span>
          </Button>
        ) : null}
        {canOpenAuthorization && (
          <Button
            variant="link"
            size="sm"
            className="text-sky-500 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300"
            aria-label={openAuthorizationLabel}
            data-testid={testId(TID_MCP_OPEN_AUTHORIZATION_BUTTON, server.name)}
            title={openAuthorizationLabel}
            onClick={() =>
              (() => onOpenAuthorization?.(server))()
            }
          >
            <ExternalLink className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">{openAuthorizationLabel}</span>
          </Button>
        )}
        {onInspect && server.enabled && server.status === "connected" ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Inspect ${server.name}`}
            title="Inspect tools, resources and prompts"
            data-testid={`mcp-inspect-${server.name}`}
            onClick={() => onInspect(server)}
          >
            <ScanSearch className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Inspect</span>
          </Button>
        ) : null}
        {onSignOut && server.enabled && isSignInCapableMcpServer(server) ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Sign out of ${server.name}`}
            title="Remove the saved sign-in; the next connection signs in again"
            data-testid={`mcp-sign-out-${server.name}`}
            onClick={() => onSignOut(server)}
          >
            <LogOut className="size-4" aria-hidden="true" />
            <span className="hidden sm:inline">Sign out</span>
          </Button>
        ) : null}
        <Switch checked={server.enabled} onCheckedChange={(v) => onToggle(server.id, v)} />
      </div>
    </div>
  );
}

/** A URL server that may sign in with OAuth (no fixed Authorization header, no client credentials). */
export function isSignInCapableMcpServer(server: OrvletMcpServer): boolean {
  const config = server.config;
  if (typeof config.url !== "string" || config.command) return false;
  if ((config.oauth as { type?: string } | undefined)?.type === "client_credentials") return false;
  const headers = { ...config.http_headers, ...config.headers };
  return !Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

export function McpServerList({
  servers,
  onCreate,
  onEdit,
  onToggle,
  onOpenAuthorization,
  onInspect,
  onSignOut,
  onAllowSignIn,
  onFixWithAgent,
  onRestart,
  emptyTitle,
  emptyDescription,
  hideMetadata = false,
  resolveBlockedReason,
}: {
  servers: OrvletMcpServer[];
  onCreate: () => void;
  onEdit: (server: OrvletMcpServer) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onOpenAuthorization?: (server: OrvletMcpServer) => void;
  /** MCP tool inspector (specs/mcp-server-mode.md); shown for connected servers. */
  onInspect?: (server: OrvletMcpServer) => void;
  /** Sign out of a URL server (specs/mcp-oauth-storage.md). */
  onSignOut?: (server: OrvletMcpServer) => void;
  /** Allow a server's OAuth sign-in (specs/mcp-oauth-storage.md, "Sign-in consent"). */
  onAllowSignIn?: (server: OrvletMcpServer) => void;
  /** Fix with agent for a failed server (specs/mcp-fix-with-agent.md). */
  onFixWithAgent?: (server: OrvletMcpServer) => void;
  /** Restart a failed server (row 2504). */
  onRestart?: (server: OrvletMcpServer) => void;
  emptyTitle: string;
  emptyDescription: string;
  hideMetadata?: boolean;
  /** The extension allowlist's reason when it blocks a server (specs/extension-allowlist.md). */
  resolveBlockedReason?: (server: OrvletMcpServer) => string | undefined;
}) {
  const { intl } = useOrvletIntl();

  if (servers.length === 0) {
    return (
      <div className="overflow-hidden rounded-xl border border-dashed border-border">
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
          <div className="space-y-1">
            <div className="text-ui-base font-medium text-foreground">{emptyTitle}</div>
            <div className="text-ui-base text-foreground-subtle">{emptyDescription}</div>
          </div>
          <Button variant="outline" size="sm" onClick={onCreate}>
            <Plus className="size-4" />
            <span>{intl.formatMessage({ id: "settings.mcp.create.open" })}</span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <SettingsResourceList
      items={servers}
      getKey={(server) => server.id}
      renderItem={(server) => (
        <McpServerItem
          server={server}
          onEdit={onEdit}
          onToggle={onToggle}
          onOpenAuthorization={onOpenAuthorization}
          onInspect={onInspect}
          onSignOut={onSignOut}
          onAllowSignIn={onAllowSignIn}
          onFixWithAgent={onFixWithAgent}
          onRestart={onRestart}
          hideMetadata={hideMetadata}
          blockedReason={resolveBlockedReason?.(server)}
        />
      )}
    />
  );
}
