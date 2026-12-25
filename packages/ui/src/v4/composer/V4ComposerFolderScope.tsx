/**
 * Folder models in the new-task composer (specs/scoped-models.md): when the draft's mentioned files
 * and folders all match a rule of this workspace, the rule's model and profile are applied once, on
 * the transition to that rule, through the same paths as the model picker and the Profile menu. The
 * rules are looked up by the workspace key only, so a remote workspace never uses a local folder's
 * rules for the same path.
 */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { FolderIcon } from "lucide-react";
import {
  formatModelDisplayName,
  ORVLET_AGENT_PROVIDER,
  pathModelScopeWorkspaceKey,
  resolvePathModelScope,
  type PathModelScopeRule,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  builtInAgentProfileItems,
  customAgentProfileItems,
  isModelConfigured,
  modelOffersReasoningLevel,
  type AgentProfileMenuItem,
} from "@/v4/composer/agentProfileMenuItems.js";
import type { ComposerFolderScopeTextStore } from "@/v4/composer/composerFolderScopeTextStore.js";
import { useApplyAgentProfile } from "@/v4/composer/useApplyAgentProfile.js";

const MENTION_LINK_PATTERN = /\[(?:\\.|[^\\\]])*\]\((?:<((?:\\.|[^>])*?)>|((?:\\.|[^)])*))\)/g;
const EVALUATE_DELAY_MS = 300;

/** Workspace-relative file and folder mentions (`[label](./path)`) of a composer message. */
export function extractMentionedWorkspacePaths(markdown: string): string[] {
  const paths: string[] = [];
  for (const match of markdown.matchAll(MENTION_LINK_PATTERN)) {
    const destination = (match[1] ?? match[2] ?? "").replace(/\\(.)/g, "$1");
    if (destination.startsWith("./")) paths.push(destination);
  }
  return paths;
}

function describeRule(rule: PathModelScopeRule): string {
  const parts = [
    rule.modelSelection ? `Model: ${formatModelDisplayName(rule.modelSelection.modelId)}` : null,
    rule.profileName ? `Profile: ${rule.profileName}` : null,
  ].filter(Boolean);
  return `Folder model for ${rule.glob}. ${parts.join(", ")}`;
}

const EMPTY_SUBSCRIBE = () => () => undefined;
const EMPTY_TEXT = () => "";

function V4ComposerFolderScopeImpl(props: {
  text?: string;
  textStore?: ComposerFolderScopeTextStore;
  workspacePath: string;
  workspaceIdentity?: string;
  draftMode?: string;
  draftPlanEnabled: boolean;
  modelSelectionView: ModelSelectionView | null;
  onSelectModel: (provider: string, model: string, sourceModel: null) => void;
  onSelectThought: (thought: string, modelContext: { provider: string; model: string }) => void;
  onSwitchMode: (mode: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const { settings } = useSettings();
  const subscribedText = useSyncExternalStore(
    props.textStore ? props.textStore.subscribe : EMPTY_SUBSCRIBE,
    props.textStore ? props.textStore.getText : EMPTY_TEXT,
    props.textStore ? props.textStore.getText : EMPTY_TEXT,
  );
  const effectiveText = props.textStore ? subscribedText : (props.text ?? "");
  const workspaceKey = pathModelScopeWorkspaceKey(props);
  const [active, setActive] = useState<PathModelScopeRule | null>(null);
  const appliedRuleIdRef = useRef<string | null>(null);
  const { applyProfile, confirmation } = useApplyAgentProfile({
    workspaceKey,
    draftMode: props.draftMode,
    draftPlanEnabled: props.draftPlanEnabled,
    modelSelectionView: props.modelSelectionView,
    onSelectModel: props.onSelectModel,
    onSelectThought: props.onSelectThought,
    onSwitchMode: props.onSwitchMode,
  });
  const latest = useRef({ props, applyProfile });
  latest.current = { props, applyProfile };
  const scopes = settings?.pathModelScopes;

  useEffect(() => {
    const timer = setTimeout(() => {
      const rule =
        resolvePathModelScope(scopes, workspaceKey, extractMentionedWorkspacePaths(effectiveText)) ?? null;
      setActive(rule);
      // Only a transition to a rule applies it; the user's later choices stand.
      if (!rule || appliedRuleIdRef.current === rule.id) {
        if (!rule) appliedRuleIdRef.current = null;
        return;
      }
      appliedRuleIdRef.current = rule.id;
      void applyRule(rule);
    }, EVALUATE_DELAY_MS);
    return () => clearTimeout(timer);
    // applyRule reads the latest callbacks from a ref.
  }, [effectiveText, scopes, workspaceKey]);

  async function applyRule(rule: PathModelScopeRule): Promise<void> {
    const { props: current, applyProfile: apply } = latest.current;
    const selection = rule.modelSelection;
    if (selection) {
      if (isModelConfigured(current.modelSelectionView, selection)) {
        current.onSelectModel(selection.providerId, selection.modelId, null);
        const level = selection.options?.reasoningLevel;
        if (level && modelOffersReasoningLevel(current.modelSelectionView, selection, level)) {
          current.onSelectThought(level, { provider: selection.providerId, model: selection.modelId });
        }
        toast(`Folder ${rule.glob}: ${formatModelDisplayName(selection.modelId)}`);
      } else {
        toast(`The folder model for ${rule.glob} is not configured; the draft keeps its model.`);
      }
    }
    if (rule.profileId) {
      const item = await findProfile(rule.profileId);
      if (item) apply(item);
      else toast(`The profile ${rule.profileName ?? rule.profileId} for ${rule.glob} was not found.`);
    }
  }

  async function findProfile(profileId: string): Promise<AgentProfileMenuItem | undefined> {
    const builtIn = builtInAgentProfileItems((descriptor, values) =>
      intl.formatMessage(descriptor, values),
    ).find((item) => item.id === profileId);
    if (builtIn) return builtIn;
    const subagentsService = services?.subagentsService;
    if (!subagentsService) return undefined;
    try {
      const result = await subagentsService.list({
        workspacePath: props.workspacePath,
        ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}),
        provider: ORVLET_AGENT_PROVIDER,
        mode: "allRuntimeScopes",
      });
      return customAgentProfileItems(result.agents).find((item) => item.id === profileId);
    } catch (error) {
      logger.warn("[folder-models] Could not list profiles", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  return (
    <>
      {confirmation}
      {active ? (
        <ControlHintTooltip title={describeRule(active)}>
          <span
            data-testid="v4-composer-folder-scope-chip"
            aria-label={describeRule(active)}
            className="flex h-7 items-center gap-1 rounded-lg px-1.5 text-ui-base text-foreground-subtle"
          >
            <FolderIcon className="size-4 shrink-0" aria-hidden />
            <span className="hidden whitespace-nowrap @xl/composer:inline">Folder: {active.glob}</span>
          </span>
        </ControlHintTooltip>
      ) : null}
    </>
  );
}

export const V4ComposerFolderScope = memo(V4ComposerFolderScopeImpl);
