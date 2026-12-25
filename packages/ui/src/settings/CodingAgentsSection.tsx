/**
 * Settings → Coding agents (specs/external-agents.md): the external ACP agents detected on the host
 * that runs the active workspace, with install hints for missing ones, and the user's own entries
 * (command, arguments and environment variable names). Nothing here installs or starts an agent.
 */
import { type ComponentProps, useState } from "react";
import { parseHarnessBundle } from "@orvlet/shared/external-agents";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Plus } from "lucide-react";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import { logger } from "@/logger.js";
import { AgentLaunchersSection } from "@/settings/AgentLaunchersSection.js";
import { TerminalAgentsSection } from "@/settings/TerminalAgentsSection.js";
import { HerdrIntegrationRow } from "@/settings/HerdrIntegrationRow.js";
import { HerdSocketApiRow } from "@/settings/HerdSocketApiRow.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { AgentRow } from "@/settings/CodingAgentRow.js";
import { AgentEnvTable, envPayload, envRowsFromAgent, type EnvRow } from "@/settings/AgentEnvTable.js";
import { AcpRegistryPanel } from "@/settings/AcpRegistryPanel.js";

interface DraftEntry {
  previousId?: string;
  instanceOf?: string;
  id: string;
  title: string;
  command: string;
  args: string;
  env: string;
  /** Environment values with the Sensitive flag (row 3104) and whether the entry is turned off. */
  envRows: EnvRow[];
  disabled: boolean;
  /** The entry's own accent colour, #rrggbb (row 3104). */
  accent: string;
  /** "agui": a loopback AG-UI endpoint (specs/ag-ui-agents.md); `command` then holds the URL. */
  kind: "command" | "agui";
}

const EMPTY_DRAFT: DraftEntry = { id: "", title: "", command: "", args: "", env: "", envRows: [], disabled: false, accent: "", kind: "command" };

function lines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function CodingAgentsSection({
  workspacePath,
  workspaceIdentity,
  onLeaveSettings,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  /** Leaves Settings after an agent launch opened its terminal tab (specs/agent-launchers.md). */
  onLeaveSettings?: () => void;
}) {
  const { intl } = useOrvletIntl();
  const catalog = useExternalAgentCatalog({ workspacePath: workspacePath ?? null, workspaceIdentity: workspaceIdentity ?? null });
  const platform = useOptionalPlatform();
  const fileService = useOptionalServices()?.fileService ?? null;
  const [draft, setDraft] = useState<DraftEntry | null>(null);
  const [busy, setBusy] = useState(false);

  const importHarnessBundle = () =>
    run(async () => {
      if (!platform?.selectFile || !fileService) return;
      const chosen = await platform.selectFile();
      if (!chosen) return;
      const text = await readLocalFileText(fileService, chosen, 1024 * 1024);
      const bundle = parseHarnessBundle(JSON.parse(text) as unknown);
      for (const agent of bundle.agents) await catalog.saveCustomAgent(agent);
      const skipped = bundle.skipped.length;
      toast(
        `Imported ${bundle.agents.length} harness${bundle.agents.length === 1 ? "" : "es"} from ${chosen}.` +
          (skipped > 0 ? ` ${skipped} entr${skipped === 1 ? "y was" : "ies were"} skipped: ${bundle.skipped.map((entry) => entry.message).join("; ")}` : ""),
        skipped > 0 ? { variant: "warning" } : undefined,
      );
    }, "Harness bundle imported.");

  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await action();
      toast(done);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("[coding-agents] saving failed", { error: message });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const launchers = (
    <>
      <AgentLaunchersSection
        workspacePath={workspacePath ?? null}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        {...(onLeaveSettings ? { onLeaveSettings } : {})}
      />
      <HerdrIntegrationRow />
      <HerdSocketApiRow />
      <TerminalAgentsSection
        workspacePath={workspacePath ?? null}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        {...(onLeaveSettings ? { onLeaveSettings } : {})}
      />
    </>
  );
  if (catalog.unavailable) {
    return (
      <div className="space-y-6">
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-coding-agents-unavailable">
          {intl.formatMessage({ id: "settings.codingAgents.unavailable" })}
        </p>
        {launchers}
      </div>
    );
  }
  const result = catalog.result;
  const builtIn = result?.agents.filter((agent) => agent.source === "builtIn") ?? [];
  const custom = result?.agents.filter((agent) => agent.source === "custom") ?? [];

  const signOut = (agent: { id: string; title: string }) => async (command: string) => {
    setBusy(true);
    try {
      const outcome = await catalog.signOutAgent(agent.id, command);
      toast(outcome.ok ? `${agent.title} signed out. Your tasks stay.` : `Sign out failed. Its output: ${outcome.output}`, outcome.ok ? undefined : { variant: "warning" });
      if (outcome.ok) await catalog.refresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const rowProps = (agent: ComponentProps<typeof AgentRow>["agent"]): ComponentProps<typeof AgentRow> => ({
    agent,
    busy,
    mcpTools: catalog.mcpTools[agent.id] ?? [],
    onMcpTools: (tools) => catalog.saveMcpTools(agent.id, tools),
    modeApproval: catalog.modeApprovals[agent.id] === true,
    onModeApproval: (enabled) => catalog.saveModeApproval(agent.id, enabled),
    clientTerminal: catalog.clientTerminals[agent.id] === true,
    onClientTerminal: (enabled) => catalog.saveClientTerminal(agent.id, enabled),
    onCompactionSettings: (settings) => catalog.saveCompactionSettings(agent.id, settings),
    signIn: catalog.signIn(agent.id),
    onSignOut: signOut(agent),
    ...(workspacePath ? { sessions: { workspacePath, workspaceKey: workspaceIdentity?.trim() || workspacePath, list: catalog.listSessions } } : {}),
  });

  const save = () => {
    if (!draft) return;
    const payload = envPayload(draft.envRows);
    if (payload.error) {
      toast(payload.error, { variant: "warning" });
      return;
    }
    const entry =
      draft.instanceOf
        ? { id: draft.id, instanceOf: draft.instanceOf, title: draft.title.trim(), accent: draft.accent.trim() || undefined, disabled: draft.disabled }
        : draft.kind === "agui"
        ? { id: draft.id.trim(), title: draft.title.trim(), aguiUrl: draft.command.trim(), ...(draft.accent.trim() ? { accent: draft.accent.trim() } : {}) }
        : {
            id: draft.id.trim(),
            title: draft.title.trim(),
            command: draft.command.trim(),
            args: lines(draft.args),
            env: lines(draft.env),
            envValues: payload.envValues,
            sensitiveEnv: payload.sensitiveEnv,
            sensitiveEnvValues: payload.sensitiveEnvValues,
            ...(draft.disabled ? { disabled: true } : {}),
            ...(draft.accent.trim() ? { accent: draft.accent.trim() } : {}),
          };
    void run(async () => {
      await catalog.saveCustomAgent(entry, draft.previousId);
      setDraft(null);
    }, intl.formatMessage({ id: "settings.codingAgents.saved" }, { name: entry.title }));
  };

  return (
    <div className="space-y-8" data-testid="settings-coding-agents">
      <div className="space-y-2 text-ui-base leading-6 text-foreground-subtle">
        <p>{intl.formatMessage({ id: "settings.codingAgents.description" })}</p>
        {result ? (
          <p className="break-all text-ui-sm">
            {intl.formatMessage({ id: "settings.codingAgents.configFile" }, { path: result.configPath })}
          </p>
        ) : null}
        {result?.configError ? (
          <p role="alert" className="text-foreground" data-testid="settings-coding-agents-config-error">
            {intl.formatMessage({ id: "settings.codingAgents.configError" }, { message: result.configError })}
          </p>
        ) : null}
        {result?.configSkipped?.map((skipped) => (
          <p key={skipped.index} role="alert" className="text-foreground">
            {intl.formatMessage(
              { id: "settings.codingAgents.configError" },
              { message: `entry ${skipped.index + 1}: ${skipped.message}` },
            )}
          </p>
        ))}
        {catalog.error ? <p role="alert" className="text-foreground">{catalog.error}</p> : null}
        <Button type="button" variant="secondary" size="sm" disabled={catalog.loading} onClick={() => void catalog.refresh()}>
          {intl.formatMessage({ id: "settings.codingAgents.refresh" })}
        </Button>
        {platform?.selectFile && fileService ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void importHarnessBundle()}
            data-testid="settings-coding-agents-import-bundle"
          >
            {intl.formatMessage({ id: "settings.codingAgents.importBundle" })}
          </Button>
        ) : null}
      </div>

      <SettingsSubsection title={intl.formatMessage({ id: "settings.codingAgents.builtIn" })}>
        <ul>
          {builtIn.map((agent) => (
            <AgentRow
              key={agent.id}
              {...rowProps(agent)}
              onVersion={() => catalog.getAgentVersion(agent.id)}
              onToggleDisabled={async (disabled) => {
                await run(
                  () => catalog.saveBuiltInDisabled(agent.id, disabled),
                  intl.formatMessage({ id: "settings.codingAgents.saved" }, { name: agent.title }),
                );
              }}
              onOpenCodeServerSave={catalog.saveOpenCodeServer}
              onOpenCodeServerTest={catalog.testOpenCodeServer}
              onOpenCodeServerRefresh={catalog.refreshOpenCodeServer}
              onOpenCodeServerRemove={catalog.removeOpenCodeServer}
              onCursorSaveApiKey={catalog.saveCursorApiKey}
              onCursorClearApiKey={catalog.clearCursorApiKey}
              onCursorInspectConfig={catalog.inspectCursorConfig}
              onUpdate={async (command) => {
                setBusy(true);
                try {
                  const outcome = await catalog.updateAgent(agent.id, command);
                  toast(
                    outcome.ok
                      ? intl.formatMessage({ id: "settings.codingAgents.update.done" }, { name: agent.title })
                      : intl.formatMessage({ id: "settings.codingAgents.update.failed" }, { output: outcome.output }),
                    outcome.ok ? undefined : { variant: "warning" },
                  );
                } catch (error) {
                  toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
                } finally {
                  setBusy(false);
                }
              }}
            />
          ))}
        </ul>
      </SettingsSubsection>

      <SettingsSubsection title={intl.formatMessage({ id: "settings.codingAgents.custom" })}>
        {custom.length === 0 ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "settings.codingAgents.noCustom" })}
          </p>
        ) : (
          <ul>
            {custom.map((agent) => (
              <AgentRow
                key={agent.id}
                {...rowProps(agent)}
                onEdit={() =>
                  setDraft({
                    previousId: agent.id,
                    instanceOf: agent.integration,
                    id: agent.id,
                    title: agent.title,
                    command: agent.endpoint ?? agent.command ?? "",
                    args: (agent.args ?? []).join("\n"),
                    env: agent.env.join("\n"),
                    envRows: envRowsFromAgent(agent),
                    disabled: agent.disabled === true,
                    accent: agent.accent ?? "",
                    kind: agent.endpoint === undefined ? "command" : "agui",
                  })
                }
                onRemove={() =>
                  void run(
                    () => catalog.removeCustomAgent(agent.id),
                    intl.formatMessage({ id: "settings.codingAgents.removed" }, { name: agent.title }),
                  )
                }
              />
            ))}
          </ul>
        )}
        {draft ? (
          <div className="space-y-3 border-t border-border px-4 py-3" data-testid="settings-coding-agent-form">
            {draft.instanceOf ? <p className="text-ui-sm text-foreground-subtle">Account {draft.id} uses {draft.instanceOf}. Its login and shared folders stay unchanged.</p> : null}
            {(
              [
                ["id", "settings.codingAgents.field.id"],
                ["title", "settings.codingAgents.field.title"],
                ["command", "settings.codingAgents.field.command"],
              ] as const
            ).filter(([field]) => !draft.instanceOf || field === "title").map(([field, label]) => (
              <label key={field} className="block space-y-1 text-ui-sm text-foreground-subtle">
                <span>
                  {intl.formatMessage({
                    id: field === "command" && draft.kind === "agui" ? "settings.codingAgents.field.aguiUrl" : label,
                  })}
                </span>
                <Input
                  value={draft[field]}
                  onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
                  data-testid={`settings-coding-agent-field-${field}`}
                />
              </label>
            ))}
            {(draft.instanceOf || draft.kind === "agui"
              ? []
              : ([
                  ["args", "settings.codingAgents.field.args"],
                  ["env", "settings.codingAgents.field.env"],
                ] as const)
            ).map(([field, label]) => (
              <label key={field} className="block space-y-1 text-ui-sm text-foreground-subtle">
                <span>{intl.formatMessage({ id: label })}</span>
                <SettingsFormTextarea
                  value={draft[field]}
                  rows={3}
                  onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
                  data-testid={`settings-coding-agent-field-${field}`}
                />
              </label>
            ))}
            {draft.instanceOf || draft.kind === "agui" ? null : <AgentEnvTable rows={draft.envRows} onChange={(envRows) => setDraft({ ...draft, envRows })} disabled={busy} />}
            <label className="block space-y-1 text-ui-sm text-foreground-subtle">
              <span>Accent colour (optional, #rrggbb)</span>
              <Input
                value={draft.accent}
                placeholder="#7c3aed"
                aria-label="Accent colour"
                maxLength={7}
                onChange={(event) => setDraft({ ...draft, accent: event.target.value })}
                data-testid="settings-coding-agent-field-accent"
              />
            </label>
            {draft.kind === "agui" ? null : (
              <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                <input type="checkbox" checked={draft.disabled} onChange={(event) => setDraft({ ...draft, disabled: event.target.checked })} data-testid="settings-coding-agent-disabled" />
                Turned off (kept in the list; its task history stays)
              </label>
            )}
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy || !draft.id.trim() || !draft.title.trim() || (!draft.instanceOf && !draft.command.trim())}
                onClick={save}
                data-testid="settings-coding-agent-save"
              >
                {intl.formatMessage({ id: "settings.codingAgents.save" })}
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setDraft(null)}>
                {intl.formatMessage({ id: "settings.codingAgents.cancel" })}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || Boolean(result?.configError)}
              onClick={() => setDraft({ ...EMPTY_DRAFT, kind: "agui", command: "http://127.0.0.1:" })}
              data-testid="settings-coding-agent-add-agui"
            >
              <Plus aria-hidden="true" />
              {intl.formatMessage({ id: "settings.codingAgents.addAgui" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || Boolean(result?.configError)}
              onClick={() => setDraft({ ...EMPTY_DRAFT })}
              data-testid="settings-coding-agent-add"
            >
              <Plus aria-hidden="true" />
              {intl.formatMessage({ id: "settings.codingAgents.add" })}
            </Button>
          </div>
        )}
      </SettingsSubsection>
      <AcpRegistryPanel
        catalog={catalog}
        busy={busy}
        run={run}
        installedIds={new Set((result?.agents ?? []).map((agent) => agent.id))}
      />
      {launchers}
    </div>
  );
}
