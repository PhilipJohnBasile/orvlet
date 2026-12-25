/**
 * One agent card in Settings → Coding agents (specs/external-agents.md): state, command line, the agent's
 * own sign-in hint, the administrator's block, and the user-initiated version check and update.
 */
import { useEffect, useRef, useState } from "react";
import {
  EXTERNAL_AGENT_MCP_DEFAULT_TOOLS,
  EXTERNAL_AGENT_MCP_TOOL_NAMES,
  type ExternalAgentCompactionSettings,
  type ExternalAgentListItem,
} from "@orvlet/shared/external-agents";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { AgentSignInPanel, type AgentSignInApi } from "@/settings/AgentSignInPanel.js";
import { AgentSessionsPanel } from "@/settings/AgentSessionsPanel.js";
import { PiSessionsPanel } from "@/settings/PiSessionsPanel.js";
import type { AgentNativeSession } from "@orvlet/services";
import { CodingAgentCompactionPanel } from "@/settings/CodingAgentCompactionPanel.js";
import { CodingAgentSignOut } from "@/settings/CodingAgentSignOut.js";
import { CursorLocalPanel } from "@/settings/CursorLocalPanel.js";
import { OpenCodeServerPanel } from "@/settings/OpenCodeServerPanel.js";
import type { CursorDiskConfigSummary } from "@orvlet/shared/cursor-local";
import type { OpenCodeServerView } from "@orvlet/shared/opencode-server";

export function AgentRow({
  agent,
  onEdit,
  onRemove, onToggleDisabled,
  onVersion,
  signIn,
  sessions,
  onUpdate,
  onSignOut,
  mcpTools = [],
  onMcpTools,
  modeApproval = false,
  onModeApproval,
  clientTerminal = false,
  onClientTerminal,
  onCompactionSettings,
  onOpenCodeServerSave,
  onOpenCodeServerTest,
  onOpenCodeServerRefresh,
  onOpenCodeServerRemove,
  onCursorSaveApiKey,
  onCursorClearApiKey,
  onCursorInspectConfig,
  busy,
}: {
  agent: ExternalAgentListItem;
  onEdit?: () => void;
  onRemove?: () => void;
  onToggleDisabled?: (disabled: boolean) => Promise<void>; // Turns a built-in agent off or on (row 3108).
  /** User-initiated only: runs the agent's --version once. */
  onVersion?: () => Promise<string | undefined>;
  /** The agent's own sign-in (row 3097); only for installed ACP agents. */
  signIn?: AgentSignInApi;
  /** The agent's own sessions for the current project (row 3101); only for installed ACP agents. */
  sessions?: { workspacePath: string; workspaceKey: string; list: (id: string, workspacePath: string) => Promise<AgentNativeSession[]> };
  /** Runs the exact update command the card showed, after the user confirms it here. */
  onUpdate?: (command: string) => Promise<void>;
  /** Runs the tool's own sign-out command after the user confirms the exact line (rows 3108, 3109, 3113). */
  onSignOut?: (command: string) => Promise<void>;
  /** Selected Orvlet MCP tools (row 3100); empty means the bridge is off for this agent. */
  mcpTools?: readonly string[];
  onMcpTools?: (tools: readonly string[]) => Promise<void>;
  /** Whether this agent's approval requests follow the task's permission mode (off by default). */
  modeApproval?: boolean;
  onModeApproval?: (enabled: boolean) => Promise<void>;
  /** Whether this ACP agent may run its commands through Orvlet terminals (row 3099); off by default. */
  clientTerminal?: boolean;
  onClientTerminal?: (enabled: boolean) => Promise<void>;
  onCompactionSettings?: (settings: ExternalAgentCompactionSettings) => Promise<void>;
  /** OpenCode's existing-server connection (row 3114). */
  onOpenCodeServerSave?: (input: { id: string; url: string; password?: string }) => Promise<OpenCodeServerView>;
  onOpenCodeServerTest?: (id: string) => Promise<OpenCodeServerView>;
  onOpenCodeServerRefresh?: (id: string) => Promise<OpenCodeServerView>;
  onOpenCodeServerRemove?: (id: string) => Promise<OpenCodeServerView>;
  /** Cursor local runtime credential and on-disk MCP/plugin config controls (row 3109). */
  onCursorSaveApiKey?: (apiKey: string) => Promise<void>;
  onCursorClearApiKey?: () => Promise<void>;
  onCursorInspectConfig?: (workspacePath?: string) => Promise<CursorDiskConfigSummary>;
  busy: boolean;
}) {
  const { intl } = useOrvletIntl();
  const [version, setVersion] = useState<string | null | undefined>(undefined);
  const [confirmingUpdate, setConfirmingUpdate] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const supportsClaudeCompaction =
    agent.protocol === "claude-stream-json" ||
    (agent.id === "claude-code" && !agent.installed && agent.protocol === undefined);
  const updateMcpTools = (next: readonly string[]) => {
    if (!onMcpTools) return;
    setMcpError(null);
    void onMcpTools(next).catch((error: unknown) => setMcpError(error instanceof Error ? error.message : String(error)));
  };
  // The detected version comes from the tool's own --version once, when the user opens this card;
  // listing agents or starting the app runs nothing (specs/external-agents.md, "Version and update").
  const versionRequestedRef = useRef(false);
  const onVersionRef = useRef(onVersion);
  onVersionRef.current = onVersion;
  useEffect(() => {
    if (versionRequestedRef.current || !agent.installed || !onVersionRef.current) return;
    versionRequestedRef.current = true;
    void onVersionRef.current().then(
      (value) => setVersion(value ?? null),
      () => setVersion(null),
    );
  }, [agent.id, agent.installed]);
  return (
    <li
      className="flex min-w-0 items-start justify-between gap-3 border-t border-border px-4 py-3 first:border-t-0"
      data-testid={`settings-coding-agent-${agent.id}`}
    >
      <div className="min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <AgentProviderIcon agentId={agent.id} className="text-foreground-subtle" />
          {agent.accent ? <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: agent.accent }} data-testid={`settings-coding-agent-accent-${agent.id}`} /> : null}
          <span className="text-ui-base font-medium text-foreground">{agent.title}</span>
          <Badge variant={agent.installed ? "secondary" : "outline"}>
            {intl.formatMessage({
              id: agent.installed ? "settings.codingAgents.installed" : "settings.codingAgents.notInstalled",
            })}
          </Badge>
        </div>
        <p className="break-all font-mono text-ui-sm text-foreground-subtle select-text">
          {agent.installed
            ? agent.commandLine
            : intl.formatMessage({ id: "settings.codingAgents.installHint" }, { hint: agent.installHint })}
        </p>
        {agent.env.length > 0 ? (
          <p className="text-ui-sm text-foreground-subtle">{agent.env.join(", ")}</p>
        ) : null}
        {agent.blockedReason ? (
          <p className="text-ui-sm text-foreground" data-testid={`settings-coding-agent-blocked-${agent.id}`}>
            {agent.blockedReason}
          </p>
        ) : null}
        {agent.accountConflict ? (
          <p className="text-ui-sm text-foreground" data-testid={`settings-coding-agent-conflict-${agent.id}`}>
            {agent.accountConflict}
          </p>
        ) : null}
        {agent.loginHint && agent.installed ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.codingAgents.loginHint" }, { hint: agent.loginHint })}
          </p>
        ) : null}
        {onModeApproval ? (
          <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-ui-sm text-foreground" data-testid={`settings-coding-agent-mode-approval-${agent.id}`}>
            <input
              type="checkbox"
              checked={modeApproval}
              disabled={busy}
              onChange={(event) => {
                setMcpError(null);
                void onModeApproval(event.target.checked).catch((error: unknown) => setMcpError(error instanceof Error ? error.message : String(error)));
              }}
              data-testid={`settings-coding-agent-mode-approval-${agent.id}-toggle`}
            />
            <span>
              Follow the task&apos;s permission mode for approvals
              <span className="block text-ui-xs text-foreground-subtle">
                Off: every request asks you. On: Ask asks, Accept edits approves edits, Auto and Full access approve
                with a notice in the task; reads never wait. Only one-time approvals are given for you.
              </span>
            </span>
          </label>
        ) : null}
        {onClientTerminal && agent.protocol === "acp" ? (
          <label className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-ui-sm text-foreground" data-testid={`settings-coding-agent-terminals-${agent.id}`}>
            <input
              type="checkbox"
              checked={clientTerminal}
              disabled={busy}
              onChange={(event) => {
                setMcpError(null);
                void onClientTerminal(event.target.checked).catch((error: unknown) => setMcpError(error instanceof Error ? error.message : String(error)));
              }}
              data-testid={`settings-coding-agent-terminals-${agent.id}-toggle`}
            />
            <span>
              Let the agent run its commands through Orvlet
              <span className="block text-ui-xs text-foreground-subtle">
                Off: the agent runs commands itself. On: each command asks you first, runs in the task folder with a minimal
                environment, and ends when the turn ends. Applies to the next task you start.
              </span>
            </span>
          </label>
        ) : null}
        {onMcpTools ? (
          <details className="rounded-md border border-border px-3 py-2" data-testid={`settings-coding-agent-mcp-${agent.id}`}>
            <summary className="cursor-pointer text-ui-sm text-foreground">
              Orvlet MCP tools: {mcpTools.length === 0 ? "Off" : `${mcpTools.length} selected`}
            </summary>
            <div className="mt-2 space-y-2">
              <p className="text-ui-xs text-foreground-subtle">
                The agent can call only the selected Orvlet tools. Every call follows Orvlet&apos;s permission
                rules; starting a task and changing projects still ask you first.
              </p>
              <div className="grid grid-cols-2 gap-1">
                {EXTERNAL_AGENT_MCP_TOOL_NAMES.map((tool) => (
                  <label key={tool} className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
                    <input
                      type="checkbox"
                      checked={mcpTools.includes(tool)}
                      disabled={busy}
                      onChange={(event) => {
                        const next = new Set(mcpTools);
                        if (event.target.checked) next.add(tool);
                        else next.delete(tool);
                        updateMcpTools([...next]);
                      }}
                      data-testid={`settings-coding-agent-mcp-${agent.id}-${tool}`}
                    />
                    <span>{tool}</span>
                  </label>
                ))}
              </div>
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => updateMcpTools([...EXTERNAL_AGENT_MCP_DEFAULT_TOOLS])}>
                  Use read-only tools
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={busy || mcpTools.length === 0} onClick={() => updateMcpTools([])}>
                  Turn off
                </Button>
              </div>
              {mcpError ? <p role="alert" className="text-ui-xs text-destructive">{mcpError}</p> : null}
            </div>
          </details>
        ) : null}
        {supportsClaudeCompaction && onCompactionSettings ? (
          <CodingAgentCompactionPanel
            agent={agent}
            busy={busy}
            onCompactionSettings={onCompactionSettings}
          />
        ) : null}
        {agent.id === "opencode" && agent.openCodeServer && onOpenCodeServerSave && onOpenCodeServerTest && onOpenCodeServerRefresh && onOpenCodeServerRemove ? (
          <OpenCodeServerPanel
            agent={agent}
            busy={busy}
            onSave={onOpenCodeServerSave}
            onTest={onOpenCodeServerTest}
            onRefresh={onOpenCodeServerRefresh}
            onRemove={onOpenCodeServerRemove}
          />
        ) : null}
        {agent.id === "cursor" && onCursorSaveApiKey && onCursorClearApiKey && onCursorInspectConfig ? (
          <CursorLocalPanel
            agent={agent}
            workspacePath={sessions?.workspacePath ?? null}
            busy={busy}
            onSaveApiKey={onCursorSaveApiKey}
            onClearApiKey={onCursorClearApiKey}
            onInspectConfig={onCursorInspectConfig}
          />
        ) : null}
        {version !== undefined ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid={`settings-coding-agent-version-${agent.id}`}>
            {version
              ? intl.formatMessage({ id: "settings.codingAgents.version.value" }, { version })
              : intl.formatMessage({ id: "settings.codingAgents.version.unknown" })}
          </p>
        ) : null}
        {onSignOut && agent.installed && agent.signOutCommand ? <CodingAgentSignOut key={JSON.stringify([agent.id, agent.integration, agent.signOutCommand])} agent={agent} busy={busy} onSignOut={onSignOut} /> : null}
        {confirmingUpdate && agent.updateCommand ? (
          <div className="space-y-1" data-testid={`settings-coding-agent-update-confirm-${agent.id}`}>
            <p className="break-all font-mono text-ui-sm text-foreground select-text">
              {intl.formatMessage({ id: "settings.codingAgents.update.prompt" }, { command: agent.updateCommand })}
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirmingUpdate(false);
                  void onUpdate?.(agent.updateCommand!);
                }}
              >
                {intl.formatMessage({ id: "settings.codingAgents.update.confirm" })}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmingUpdate(false)}>
                {intl.formatMessage({ id: "settings.codingAgents.update.cancel" })}
              </Button>
            </div>
          </div>
        ) : null}
        {agent.registry ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid={`settings-coding-agent-registry-${agent.id}`}>
            {intl.formatMessage(
              { id: "settings.codingAgents.registry.managed" },
              {
                version: agent.registry.version,
                license: agent.registry.license ?? intl.formatMessage({ id: "settings.codingAgents.registry.licenseUnknown" }),
              },
            )}
          </p>
        ) : null}
        {agent.installed && signIn && (agent.protocol === "acp" || agent.protocol === "cursor-local") ? <AgentSignInPanel agentId={agent.id} api={signIn} {...(sessions ? { cwd: sessions.workspacePath } : {})} /> : null}
        {agent.installed && sessions && agent.id === "pi" ? <PiSessionsPanel workspacePath={sessions.workspacePath} /> : null}{agent.installed && sessions && (agent.protocol === "acp" || agent.protocol === "cursor-local") ? <AgentSessionsPanel agentId={agent.id} agentTitle={agent.title} {...sessions} /> : null}
      </div>
      {onEdit || onRemove || onToggleDisabled || (agent.installed && (onVersion || agent.updateCommand)) ? (
        <div className="flex shrink-0 gap-1">
          {onToggleDisabled ? (
            <Button type="button" variant="ghost" size="sm" disabled={busy} data-testid={`settings-coding-agent-toggle-disabled-${agent.id}`} onClick={() => void onToggleDisabled(agent.disabled !== true)}>
              {intl.formatMessage({ id: agent.disabled ? "settings.codingAgents.turnOn" : "settings.codingAgents.turnOff" })}
            </Button>
          ) : null}
          {agent.installed && onVersion ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void onVersion().then((value) => setVersion(value ?? null), () => setVersion(null))}
              data-testid={`settings-coding-agent-check-version-${agent.id}`}
            >
              {intl.formatMessage({ id: "settings.codingAgents.version.check" })}
            </Button>
          ) : null}
          {agent.installed && agent.updateCommand && onUpdate ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmingUpdate(true)}
              data-testid={`settings-coding-agent-update-${agent.id}`}
            >
              {intl.formatMessage({ id: "settings.codingAgents.update" })}
            </Button>
          ) : null}
          {onEdit ? (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onEdit}>
              {intl.formatMessage({ id: "settings.codingAgents.edit" })}
            </Button>
          ) : null}
          {onRemove ? (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onRemove}>
              {intl.formatMessage({ id: "settings.codingAgents.remove" })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
