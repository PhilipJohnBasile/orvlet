// Settings → General → Quick Entry → Ask presets (specs/desktop-windows.md, section 3, "Ask presets",
// row 2451): a `/command` the panel can start a question with, the custom agent profile whose
// instructions are the task's system prompt, and optionally the model it fixes. The profile is
// edited under Settings → Agents, so this editor never duplicates a prompt.
import { useCallback, useEffect, useMemo, useState } from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import {
  QUICK_ENTRY_MAX_PRESETS,
  QUICK_ENTRY_PRESET_COMMAND_PATTERN,
  ORVLET_AGENT_PROVIDER,
  type AgentSummary,
  type QuickEntryPreset,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

const NO_MODEL = "__project__";

/** A Select value for a preset's fixed model: the registry's own provider/model encoding. Pure. */
export function quickEntryPresetModelValue(preset: Pick<QuickEntryPreset, "providerId" | "modelId">): string {
  return preset.providerId && preset.modelId
    ? encodeCustomModelValue(preset.providerId, preset.modelId)
    : NO_MODEL;
}

/** The model a Select value fixes, or neither for the project default. Pure. */
export function quickEntryPresetModelFromValue(value: string): { providerId?: string; modelId?: string } {
  if (value === NO_MODEL) return {};
  const decoded = decodeCustomModelValue(value);
  return decoded?.modelName
    ? { providerId: decoded.providerId, modelId: decoded.modelName }
    : {};
}

/** Why a draft preset cannot be saved yet, in plain English, or undefined. Pure. */
export function quickEntryPresetProblem(preset: QuickEntryPreset, others: readonly QuickEntryPreset[]): string | undefined {
  if (!QUICK_ENTRY_PRESET_COMMAND_PATTERN.test(preset.command)) {
    return "A command is lower-case letters, digits and dashes.";
  }
  if (others.some((other) => other.command === preset.command)) return "Another preset uses this command.";
  if (!preset.profile.trim()) return "Choose the agent profile whose instructions the preset sends.";
  return undefined;
}

export function QuickEntryPresetsEditor({
  presets,
  save,
}: {
  presets: readonly QuickEntryPreset[];
  save: (presets: QuickEntryPreset[]) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const services = useBaseWorkspaceServices();
  const { modelSelectionService } = services;
  const modelSelectionRead = useModelSelectionServiceView(modelSelectionService);
  const modelGroups = useMemo(
    () =>
      modelSelectionRead.state.status === "ready"
        ? buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, modelSelectionRead.state.view)
        : [],
    [modelSelectionRead.state],
  );
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const workspacePath = projects.find((project) => !project.isNoProject)?.workspacePath;
  const [profiles, setProfiles] = useState<readonly AgentSummary[]>([]);
  const [drafts, setDrafts] = useState<QuickEntryPreset[]>(() => [...presets]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setDrafts([...presets]);
  }, [presets]);

  const loadProfiles = useCallback(async () => {
    if (!services.subagentsService || !workspacePath) return;
    try {
      const result = await services.subagentsService.list({ workspacePath, provider: ORVLET_AGENT_PROVIDER });
      setProfiles(result.agents.filter((agent) => agent.source !== "plugin" && agent.source !== "built-in"));
    } catch (loadError) {
      logger.warn("[quick-entry] listing agent profiles failed", String(loadError));
    }
  }, [services.subagentsService, workspacePath]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const write = async (next: QuickEntryPreset[]) => {
    const problem = next.map((preset) => quickEntryPresetProblem(preset, next.filter((item) => item !== preset))).find(Boolean);
    setError(problem ?? null);
    if (problem) return;
    setBusy(true);
    try {
      await save(next);
      setDrafts(next);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setBusy(false);
    }
  };

  const patch = (index: number, change: Partial<QuickEntryPreset>) => {
    setDrafts((current) => current.map((preset, position) => (position === index ? { ...preset, ...change } : preset)));
  };

  return (
    <div className="space-y-3 border-t border-border py-3" data-testid="settings-quick-entry-presets">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-ui-base font-medium text-foreground">Ask presets</div>
          <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
            Type <code className="font-mono text-ui-xs text-foreground">/command</code> in Quick Entry to apply an agent profile&apos;s instructions and optional model.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy || drafts.length >= QUICK_ENTRY_MAX_PRESETS}
          data-testid="quick-entry-preset-add"
          onClick={() => setDrafts((current) => [...current, { command: "", profile: "" }])}
        >
          <PlusIcon aria-hidden="true" />
          Add preset
        </Button>
      </div>
      {drafts.map((preset, index) => (
        <div key={`${index}:${preset.command}`} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Command
            <span className="flex items-center gap-1">
              <span aria-hidden="true">/</span>
              <Input
                value={preset.command}
                aria-label="Preset command"
                data-testid="quantized-preset-command"
                className="w-32"
                onChange={(event) => patch(index, { command: event.target.value.trim().toLowerCase() })}
              />
            </span>
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Agent profile
            <Select
              value={preset.profile}
              onValueChange={(value) => patch(index, { profile: value })}
            >
              <SelectTrigger aria-label="Agent profile" className="w-56" data-testid="quick-entry-preset-profile">
                <SelectValue placeholder="Choose a profile" />
              </SelectTrigger>
              <SelectContent>
                {profiles.map((profile) => (
                  <SelectItem key={profile.id} value={profile.name}>
                    {profile.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Model
            <Select
              value={quickEntryPresetModelValue(preset)}
              onValueChange={(value) => patch(index, quickEntryPresetModelFromValue(value))}
            >
              <SelectTrigger aria-label="Model" className="w-64" data-testid="quick-entry-preset-model">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_MODEL}>The project&apos;s default model</SelectItem>
                {modelGroups.flatMap((group) =>
                  group.items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.name} · {group.label}
                    </SelectItem>
                  )),
                )}
              </SelectContent>
            </Select>
          </label>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="Remove this preset"
            data-testid="quick-entry-preset-remove"
            onClick={() => void write(drafts.filter((_, position) => position !== index))}
          >
            <Trash2Icon aria-hidden="true" />
          </Button>
        </div>
      ))}
      {drafts.length > 0 || error ? (
        <div className="flex flex-wrap items-center gap-2">
          {drafts.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={busy}
              data-testid="quick-entry-preset-save"
              onClick={() => void write(drafts)}
            >
              Save presets
            </Button>
          ) : null}
          {error ? (
            <span className="text-ui-sm text-destructive" role="alert" data-testid="quick-entry-preset-error">
              {error}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
