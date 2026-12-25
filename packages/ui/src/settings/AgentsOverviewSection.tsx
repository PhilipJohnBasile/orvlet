/**
 * One Agents list (specs/ui-redesign.md, row P3-2): agent profiles and subagents, external coding agents and the
 * user's bot in one list, each row edited in the same form. The form has the same fields in the same order for every
 * kind (name, description, instructions, enabled); the instructions field holds the kind's own text (a profile's
 * system prompt, the bot's goals or an external agent's command line). Saving calls the same service the kind's
 * Settings page calls, so nothing is renamed or dropped and the pages below stay the full editors.
 */
import { useCallback, useEffect, useState } from "react";
import { Bot, Sparkles } from "lucide-react";
import { ORVLET_AGENT_PROVIDER, type AgentSummary, type SubAgentConfig } from "@orvlet/shared";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useDot } from "@/hooks/useDot.js";
import { logger } from "@/logger.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";

type AgentKind = "profile" | "external" | "bot";

export interface AgentListRow {
  kind: AgentKind;
  id: string;
  name: string;
  description: string;
  instructions: string;
  enabled: boolean;
  editable: boolean;
  detail: string;
  agent?: AgentSummary;
  external?: ExternalAgentListItem;
}

function toEditable(agent: AgentSummary): boolean {
  return (agent.scope === "user" || agent.scope === "workspace") && agent.source === "user" && agent.readOnly !== true;
}

function toConfig(agent: AgentSummary, values: { name: string; description: string; instructions: string }): SubAgentConfig {
  return {
    name: values.name,
    description: values.description,
    systemPrompt: values.instructions,
    ...(agent.color ? { color: agent.color } : {}),
    ...(agent.avatar ? { avatar: agent.avatar } : {}),
    ...(agent.modelSelection ? { modelSelection: agent.modelSelection } : {}),
    ...(agent.generationDefaults ? { generationDefaults: agent.generationDefaults } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.disallowedTools ? { disallowedTools: agent.disallowedTools } : {}),
    ...(agent.injectAgentsMd !== undefined ? { injectAgentsMd: agent.injectAgentsMd } : {}),
    ...(agent.skills ? { skills: agent.skills } : {}),
    ...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
    ...(agent.promptProfile ? { promptProfile: agent.promptProfile } : {}),
    ...(agent.defaultPermissionMode ? { defaultPermissionMode: agent.defaultPermissionMode } : {}),
    ...(agent.maxTurns !== undefined ? { maxTurns: agent.maxTurns } : {}),
    ...(agent.autoCompact ? { autoCompact: agent.autoCompact } : {}),
    ...(agent.background !== undefined ? { background: agent.background } : {}),
    ...(agent.memory ? { memory: agent.memory } : {}),
    ...(agent.mcpServers ? { mcpServers: agent.mcpServers } : {}),
  };
}

export function AgentsOverviewSection({ workspacePath, workspaceIdentity }: { workspacePath?: string | null; workspaceIdentity?: string }) {
  const services = useBaseWorkspaceServices();
  const dot = useDot();
  const external = useExternalAgentCatalog({ workspacePath: workspacePath ?? null, workspaceIdentity: workspaceIdentity ?? null });
  const [profiles, setProfiles] = useState<readonly AgentSummary[]>([]);
  const [editing, setEditing] = useState<AgentListRow | null>(null);
  const loadProfiles = useCallback(async () => {
    if (!workspacePath || !services.subagentsService) return;
    try {
      const result = await services.subagentsService.list({ workspacePath, workspaceIdentity, provider: ORVLET_AGENT_PROVIDER });
      setProfiles(result.agents.filter((agent) => agent.source !== "plugin"));
    } catch (error) {
      logger.warn("[agents-overview] listing agent profiles failed", String(error));
    }
  }, [services.subagentsService, workspaceIdentity, workspacePath]);
  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const settings = dot.view?.settings ?? null;
  const rows: AgentListRow[] = [
    ...(settings
      ? [{
          kind: "bot" as const,
          id: "bot",
          name: settings.name,
          description: settings.about || "Your personal agent.",
          instructions: settings.goals.map((goal) => goal.text).join("\n"),
          enabled: settings.enabled,
          editable: true,
          detail: settings.enabled ? "On" : "Off",
        }]
      : []),
    ...profiles.map((agent) => ({
      kind: "profile" as const,
      id: agent.id,
      name: agent.name,
      description: agent.description,
      instructions: agent.systemPrompt,
      enabled: agent.enabled,
      editable: toEditable(agent),
      detail: `${agent.scope} profile${agent.readOnly ? ", read-only" : ""}`,
      agent,
    })),
    ...(external.result?.agents ?? []).map((agent) => ({
      kind: "external" as const,
      id: agent.id,
      name: agent.title,
      description: agent.commandLine ?? agent.installHint,
      instructions: agent.command ?? agent.endpoint ?? agent.commandLine ?? "",
      enabled: agent.installed,
      editable: agent.source === "custom",
      detail: agent.source === "custom" ? "External agent" : "External agent (built in)",
      external: agent,
    })),
  ];

  const save = async (row: AgentListRow, values: { name: string; description: string; instructions: string; enabled: boolean }) => {
    if (row.kind === "bot") {
      await dot.run((service) =>
        service.saveProfile({
          enabled: values.enabled,
          name: values.name,
          about: values.description,
          goals: values.instructions.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean),
        }),
      );
      return;
    }
    if (row.kind === "profile" && row.agent) {
      await services.subagentsService!.updateAgent({
        agentId: row.agent.id,
        config: toConfig(row.agent, values),
        oldFilePath: row.agent.path,
        provider: ORVLET_AGENT_PROVIDER,
        ...(workspacePath ? { workspacePath } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      if (row.agent.scope === "user") {
        await services.subagentsService!.setEnabled({ agentId: row.agent.id, enabled: values.enabled });
      }
      await loadProfiles();
      return;
    }
    if (row.kind === "external" && row.external) {
      await external.saveCustomAgent(
        {
          id: row.external.id,
          title: values.name,
          command: values.instructions,
          args: row.external.args ?? [],
          env: row.external.env,
        },
        row.external.id,
      );
    }
  };

  const submit = async (row: AgentListRow, values: { name: string; description: string; instructions: string; enabled: boolean }): Promise<boolean> => {
    try {
      await save(row, values);
      toast(`${values.name.trim() || row.name} saved.`);
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : "That did not work.", { variant: "warning" });
      return false;
    }
  };

  return (
    <div className="space-y-3" data-testid="agents-overview">
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Agent profiles, subagents, external agents and your bot, in one list. Each row opens the same edit form; the full pages stay below.
      </p>
      <ul className="overflow-hidden rounded-xl border border-border">
        {rows.map((row) => (
          <li key={`${row.kind}:${row.id}`} className="flex min-w-0 items-start justify-between gap-3 border-t border-border px-4 py-3 first:border-t-0" data-testid={`agents-overview-row-${row.kind}-${row.name}`} data-agent-name={row.name}>
            <div className="flex min-w-0 items-start gap-3">
              <span className="mt-0.5 text-foreground-subtle" aria-hidden="true">
                {row.kind === "bot" ? <Sparkles className="size-4" /> : row.kind === "external" ? <AgentProviderIcon agentId={row.id} /> : <Bot className="size-4" />}
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui-base font-medium text-foreground">{row.name}</span>
                  <Badge variant="outline">{row.kind === "profile" ? "Profile or subagent" : row.kind === "external" ? "External agent" : "Bot"}</Badge>
                  <span className="text-ui-sm text-foreground-subtle">{row.detail}</span>
                </div>
                <p className="truncate text-ui-sm text-foreground-subtle">{row.description}</p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`agents-overview-edit-${row.kind}-${row.name}`}
              disabled={!row.editable}
              onClick={() => setEditing(row)}
            >
              Edit
            </Button>
          </li>
        ))}
        {rows.length === 0 ? <li className="px-4 py-3 text-ui-base text-foreground-subtle">No agents yet.</li> : null}
      </ul>
      {editing ? (
        <AgentEditDialog
          key={`${editing.kind}:${editing.id}`}
          row={editing}
          onSubmit={(values) => submit(editing, values)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

function AgentEditDialog({
  row,
  onSubmit,
  onClose,
}: {
  row: AgentListRow;
  onSubmit: (values: { name: string; description: string; instructions: string; enabled: boolean }) => Promise<boolean>;
  onClose: () => void;
}) {
  const [name, setName] = useState(row.name);
  const [description, setDescription] = useState(row.description);
  const [instructions, setInstructions] = useState(row.instructions);
  const [enabled, setEnabled] = useState(row.enabled);
  const [busy, setBusy] = useState(false);
  const instructionsLabel = row.kind === "bot" ? "Goals" : row.kind === "external" ? "Command line" : "Instructions";
  const save = async () => {
    setBusy(true);
    try {
      if (await onSubmit({ name: name.trim(), description: description.trim(), instructions, enabled })) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-lg" data-testid="agent-edit-dialog">
        <DialogHeader>
          <DialogTitle>Edit agent</DialogTitle>
          <DialogDescription>The same form for a profile, an external agent and your bot.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <label className="block space-y-1 text-ui-sm">
            <span className="font-medium text-foreground">Name</span>
            <Input value={name} onChange={(event) => setName(event.currentTarget.value)} data-testid="agent-edit-name" />
          </label>
          <label className="block space-y-1 text-ui-sm">
            <span className="font-medium text-foreground">Description</span>
            <SettingsFormTextarea value={description} onChange={(event) => setDescription(event.currentTarget.value)} rows={2} data-testid="agent-edit-description" />
          </label>
          <label className="block space-y-1 text-ui-sm">
            <span className="font-medium text-foreground">{instructionsLabel}</span>
            <SettingsFormTextarea value={instructions} onChange={(event) => setInstructions(event.currentTarget.value)} rows={5} data-testid="agent-edit-instructions" />
          </label>
          <div className="flex items-center justify-between gap-3 text-ui-sm">
            <span className="font-medium text-foreground">Enabled</span>
            <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="Enabled" data-testid="agent-edit-enabled" />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={() => void save()} disabled={busy || !name.trim()} data-testid="agent-edit-save">Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
