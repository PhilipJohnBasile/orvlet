/**
 * Settings → Model providers → Default models: the model cycle list and the folder models of the
 * active project (specs/scoped-models.md). Both are app settings; folder rules are stored under the
 * project's workspace key only.
 */
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { completeNewModelSelection } from "@orvlet/provider";
import type { ModelSelectionView } from "@orvlet/services";
import {
  formatModelDisplayName,
  formatProviderDisplayName,
  MODEL_CYCLE_LIST_MAX,
  ORVLET_AGENT_PROVIDER,
  PATH_MODEL_SCOPE_MAX_RULES,
  pathModelScopeWorkspaceKey,
  validateFileChangedGlob,
  type AppSettings,
  type ModelSelection,
  type PathModelScopeRule,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { decodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { logger } from "@/logger.js";
import { ModelConfigSelect, type ModelSelectGroup } from "@/ModelConfigSelect.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import {
  builtInAgentProfileItems,
  customAgentProfileItems,
  type AgentProfileMenuItem,
} from "@/v4/composer/agentProfileMenuItems.js";

const NEVER_LOCKED = () => false;
const PICK_TRIGGER_CLASS =
  "h-8 w-fit max-w-64 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input";
const NO_PROFILE = "none";

function providerLabelFor(providerId: string, view: ModelSelectionView | null): string {
  const provider = view?.providers.find((candidate) => candidate.providerId === providerId);
  return formatProviderDisplayName(provider?.providerName?.trim() || providerId);
}

function selectionLabel(selection: ModelSelection, view: ModelSelectionView | null = null): string {
  const level = selection.options?.reasoningLevel;
  const provider = providerLabelFor(selection.providerId, view);
  return `${provider} · ${formatModelDisplayName(selection.modelId)}${
    level && level !== "default" ? ` · ${level}` : ""
  }`;
}

function pickerSelection(value: string, view: ModelSelectionView | null): ModelSelection | undefined {
  const decoded = decodeCustomModelValue(value);
  if (!decoded?.modelName || !view) return undefined;
  return completeNewModelSelection(view, { providerId: decoded.providerId, modelId: decoded.modelName }) ?? undefined;
}

function move<T>(list: readonly T[], index: number, delta: number): T[] {
  const next = [...list];
  const target = index + delta;
  if (target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

function useSettingsSaver(): {
  settings: AppSettings | null;
  save: (patch: Partial<AppSettings>, what: string) => Promise<void>;
} {
  const { settings, update } = useSettings();
  const save = useCallback(
    async (patch: Partial<AppSettings>, what: string) => {
      try {
        await update(patch);
      } catch (error) {
        logger.warn("[ScopedModelsSettings] settings update failed", { what, error });
        toast(`Could not save the ${what}.`, { variant: "warning" });
      }
    },
    [update],
  );
  return { settings, save };
}

function AddModelPicker({
  modelGroups,
  modelSelectionView,
  label,
  onPick,
  testId,
}: {
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView: ModelSelectionView | null;
  label: string;
  onPick: (selection: ModelSelection) => void;
  testId: string;
}) {
  return (
    <span data-testid={testId} className="inline-flex min-w-0">
      <ModelConfigSelect
        modelGroups={modelGroups}
        normalizedValue=""
        triggerLabel={label}
        showManageModelsAction={false}
        lockReasonMessage=""
        isItemLocked={NEVER_LOCKED}
        onValueChange={(value) => {
          const selection = pickerSelection(value, modelSelectionView);
          if (selection) onPick(selection);
        }}
        contentSide="bottom"
        contentAlign="start"
        focusSelectorOnClose={null}
        labelVisibilityClassName="inline-flex min-w-0"
        triggerClassName={PICK_TRIGGER_CLASS}
        triggerLabelClassName="inline-flex min-w-0 truncate text-left"
        disabled={!modelSelectionView}
      />
    </span>
  );
}

export function ModelCycleListSettings({
  modelGroups,
  modelSelectionView,
}: {
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView: ModelSelectionView | null;
}) {
  const { settings, save } = useSettingsSaver();
  const list = settings?.modelCycleList ?? [];
  const shortcut = useShortcutCommandLabel("cycleModelForward");
  const saveList = (next: ModelSelection[]) => void save({ modelCycleList: next }, "cycle list");
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="model-cycle-list">
        <div>
          <p className="text-ui-base font-medium text-foreground">Cycle list</p>
          <p className="text-ui-caption text-foreground-subtle">
            {shortcut ? `${shortcut} switches` : "The cycle shortcut switches"} the current task to the
            next model of this list. Set the shortcuts in Settings → Shortcuts.
          </p>
        </div>
        {list.length > 0 ? (
          <ol className="space-y-1" aria-label="Cycle list models">
            {list.map((entry, index) => {
              const label = selectionLabel(entry, modelSelectionView);
              return (
                <li
                  key={`${entry.providerId}/${entry.modelId}/${entry.options?.reasoningLevel ?? ""}/${index}`}
                  className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1"
                >
                  <span className="flex min-w-0 items-center gap-2 text-ui-base text-foreground">
                    <span className="shrink-0 text-foreground-subtle">{index + 1}.</span>
                    <ModelMark
                      label={entry.modelId}
                      providerLabel={providerLabelFor(entry.providerId, modelSelectionView)}
                      className="size-4"
                    />
                    <span className="min-w-0 truncate" title={`${entry.providerId}/${entry.modelId}`}>
                      {label}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${label} up`} disabled={index === 0} onClick={() => saveList(move(list, index, -1))}>
                      <ArrowUpIcon className="size-3.5" aria-hidden />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${label} down`} disabled={index === list.length - 1} onClick={() => saveList(move(list, index, 1))}>
                      <ArrowDownIcon className="size-3.5" aria-hidden />
                    </Button>
                    <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${label}`} onClick={() => saveList(list.filter((_, i) => i !== index))}>
                      Remove
                    </Button>
                  </span>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="text-ui-caption text-foreground-subtle">No models yet.</p>
        )}
        {list.length < MODEL_CYCLE_LIST_MAX ? (
          <AddModelPicker
            testId="model-cycle-list-add"
            label="Add a model"
            modelGroups={modelGroups}
            modelSelectionView={modelSelectionView}
            onPick={(selection) => saveList([...list, selection])}
          />
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}

export interface FolderModelsWorkspace {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  isProject: boolean;
  label?: string;
}

export function FolderModelsSettings({
  workspace,
  modelGroups,
  modelSelectionView,
}: {
  workspace: FolderModelsWorkspace;
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView: ModelSelectionView | null;
}) {
  const { intl } = useOrvletIntl();
  const { settings, save } = useSettingsSaver();
  const [glob, setGlob] = useState("");
  const [model, setModel] = useState<ModelSelection | undefined>();
  const [profileId, setProfileId] = useState(NO_PROFILE);
  const [error, setError] = useState<string | null>(null);
  const services = useOptionalServices();
  const [customProfiles, setCustomProfiles] = useState<AgentProfileMenuItem[]>([]);
  const path = workspace.workspacePath?.trim();
  useEffect(() => {
    const subagentsService = services?.subagentsService;
    if (!path || !workspace.isProject || !subagentsService) return;
    let cancelled = false;
    subagentsService
      .list({
        workspacePath: path,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        provider: ORVLET_AGENT_PROVIDER,
        mode: "allRuntimeScopes",
      })
      .then((result) => {
        if (!cancelled) setCustomProfiles(customAgentProfileItems(result.agents));
      })
      .catch((error: unknown) => {
        logger.warn("[FolderModelsSettings] Could not list profiles", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [path, services?.subagentsService, workspace.isProject, workspace.workspaceIdentity]);
  const profiles = useMemo(
    () => [
      ...builtInAgentProfileItems((descriptor, values) => intl.formatMessage(descriptor, values)).filter(
        (item) => item.id !== "default",
      ),
      ...customProfiles,
    ],
    [customProfiles, intl],
  );
  if (!workspace.isProject || !path) {
    return (
      <SettingsGroupCard>
        <p className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="folder-models-no-project">
          Open a project to set folder models.
        </p>
      </SettingsGroupCard>
    );
  }
  const workspaceKey = pathModelScopeWorkspaceKey({
    workspacePath: path,
    ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
  });
  const scopes = settings?.pathModelScopes ?? {};
  const rules = scopes[workspaceKey]?.rules ?? [];
  const saveRules = (next: PathModelScopeRule[]) => {
    const nextScopes = { ...scopes };
    if (next.length > 0) nextScopes[workspaceKey] = { rules: next };
    else delete nextScopes[workspaceKey];
    void save({ pathModelScopes: nextScopes }, "folder models");
  };
  const addRule = () => {
    const trimmed = glob.trim();
    const problem = validateFileChangedGlob(trimmed);
    if (problem) {
      setError(problem.replace("file pattern", "folder pattern"));
      return;
    }
    if (!model && profileId === NO_PROFILE) {
      setError("Choose a model or a profile for this folder.");
      return;
    }
    const profile = profiles.find((item) => item.id === profileId);
    setError(null);
    saveRules([
      ...rules,
      {
        id: `rule-${Date.now().toString(36)}`,
        glob: trimmed.replace(/\\/g, "/"),
        ...(model ? { modelSelection: model } : {}),
        ...(profile ? { profileId: profile.id, profileName: profile.name } : {}),
      },
    ]);
    setGlob("");
    setModel(undefined);
    setProfileId(NO_PROFILE);
  };
  const projectName = workspace.label?.trim() || path.split("/").filter(Boolean).at(-1) || path;
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="folder-models">
        <div>
          <p className="text-ui-base font-medium text-foreground">Folder models for {projectName}</p>
          <p className="text-ui-caption text-foreground-subtle">
            A new task whose message mentions only files in a folder starts with that folder's model
            and profile. The first matching rule wins. These rules belong to this project only
            {workspace.workspaceIdentity ? " (this remote workspace)" : ""}.
          </p>
        </div>
        {rules.length > 0 ? (
          <ol className="space-y-1" aria-label={`Folder model rules for ${projectName}`}>
            {rules.map((rule, index) => (
              <li key={rule.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1" data-testid={`folder-model-rule-${index}`}>
                <span className="flex min-w-0 items-center gap-2 text-ui-base text-foreground">
                  <span className="shrink-0 font-mono">{rule.glob}</span>
                  <span className="shrink-0 text-foreground-subtle">→</span>
                  {rule.modelSelection ? (
                    <ModelMark
                      label={rule.modelSelection.modelId}
                      providerLabel={providerLabelFor(rule.modelSelection.providerId, modelSelectionView)}
                      className="size-4"
                    />
                  ) : null}
                  <span className="min-w-0 truncate">
                    {[rule.modelSelection ? selectionLabel(rule.modelSelection, modelSelectionView) : null, rule.profileName ? `Profile: ${rule.profileName}` : null]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1">
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move rule ${rule.glob} up`} disabled={index === 0} onClick={() => saveRules(move(rules, index, -1))}>
                    <ArrowUpIcon className="size-3.5" aria-hidden />
                  </Button>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move rule ${rule.glob} down`} disabled={index === rules.length - 1} onClick={() => saveRules(move(rules, index, 1))}>
                    <ArrowDownIcon className="size-3.5" aria-hidden />
                  </Button>
                  <Button type="button" variant="ghost" size="sm" aria-label={`Remove rule ${rule.glob}`} onClick={() => saveRules(rules.filter((candidate) => candidate.id !== rule.id))}>
                    Remove
                  </Button>
                </span>
              </li>
            ))}
          </ol>
        ) : null}
        {rules.length < PATH_MODEL_SCOPE_MAX_RULES ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              {...TECHNICAL_INPUT_ATTRIBUTES}
              aria-label="Folder pattern"
              placeholder="docs/**"
              size="lg"
              className="h-8 w-44"
              data-testid="folder-models-glob"
              value={glob}
              onChange={(event) => setGlob(event.target.value)}
              onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                if (event.key === "Enter") addRule();
              }}
            />
            <AddModelPicker
              testId="folder-models-model"
              label={model ? selectionLabel(model, modelSelectionView) : "Model"}
              modelGroups={modelGroups}
              modelSelectionView={modelSelectionView}
              onPick={setModel}
            />
            <Select value={profileId} onValueChange={setProfileId}>
              <SelectTrigger className="h-8 w-40 justify-between" aria-label="Profile">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_PROFILE}>No profile</SelectItem>
                {profiles.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" size="sm" data-testid="folder-models-add" onClick={addRule}>
              Add rule
            </Button>
          </div>
        ) : null}
        {error ? <p className="text-ui-caption text-destructive" role="alert">{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
