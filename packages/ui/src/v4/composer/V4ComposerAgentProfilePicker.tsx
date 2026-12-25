/**
 * Main-agent profile control of the composer (specs/agent-profiles.md).
 *
 * - New-task draft: a "Profile: <name>" menu with Default, Reviewer, Planner and the Markdown
 *   profiles of the project and the user. The choice lives in the draft store and is sent with the
 *   task's createSession; the runtime resolves and keeps it.
 * - Existing task: a read-only chip with the task's profile from the conversation snapshot, or
 *   nothing when the task has none.
 */
import { COMPOSER_COLLAPSE_PRIORITY } from "@/prompt-editor/composerCollapsePriority.js";
import { memo, useCallback, useMemo, useState } from "react";
import { BotIcon, ChevronDownIcon } from "lucide-react";
import {
  ORVLET_AGENT_PROVIDER,
  TID_V4_COMPOSER_INPUT,
} from "@orvlet/shared";
import {
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  type SessionAgentProfileState,
} from "@orvlet/shared/agent-profiles";
import type { ModelSelectionView } from "@orvlet/services";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { isCoarseTouchDevice } from "@/lib/pickerFocus.js";
import { logger } from "@/logger.js";
import { selectDraftAgentProfile, useDraftAgentProfileStore } from "@/store/draftAgentProfileStore.js";
import {
  builtInAgentProfileItems,
  customAgentProfileItems,
  dotAgentProfileItem,
  type AgentProfileMenuItem,
} from "@/v4/composer/agentProfileMenuItems.js";
import { useApplyAgentProfile } from "@/v4/composer/useApplyAgentProfile.js";

interface V4ComposerAgentProfilePickerProps {
  workspacePath: string;
  workspaceIdentity?: string;
  /** null for the new-task draft. */
  sessionId: string | null;
  /** The task's profile from the conversation snapshot (`config.agentProfile`). */
  sessionAgentProfile?: SessionAgentProfileState;
  disabled: boolean;
  draftPlanEnabled: boolean;
  /** The draft's permission mode, for the profile's default permission mode. */
  draftMode?: string;
  modelSelectionView: ModelSelectionView | null;
  onSelectModel: (provider: string, model: string, sourceModel: null) => void;
  onSelectThought?: (thought: string, modelContext: { provider: string; model: string }) => void;
  onSwitchMode: (mode: string) => void;
}

function V4ComposerAgentProfilePickerImpl(props: V4ComposerAgentProfilePickerProps) {
  const { intl } = useOrvletIntl();
  if (props.sessionId !== null) {
    if (!props.sessionAgentProfile) return null;
    const label = intl.formatMessage(
      { id: "agentLayer.profile.trigger" },
      { name: props.sessionAgentProfile.name },
    );
    return (
      <ControlHintTooltip title={intl.formatMessage({ id: "agentLayer.profile.sessionHint" })}>
        <span
          data-testid="v4-composer-agent-profile-chip"
          aria-label={intl.formatMessage(
            { id: "agentLayer.profile.accessibleName" },
            { name: props.sessionAgentProfile.name },
          )}
          className="flex h-7 items-center gap-1 rounded-lg px-1.5 text-ui-base text-foreground-subtle"
        >
          <BotIcon className="size-4 shrink-0" aria-hidden />
          <span className="hidden whitespace-nowrap @xl/composer:inline">{label}</span>
        </span>
      </ControlHintTooltip>
    );
  }
  return <DraftAgentProfileMenu {...props} />;
}

function DraftAgentProfileMenu({
  workspacePath,
  workspaceIdentity,
  disabled,
  draftPlanEnabled,
  draftMode,
  modelSelectionView,
  onSelectModel,
  onSelectThought,
  onSwitchMode,
}: V4ComposerAgentProfilePickerProps) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const chosen = useDraftAgentProfileStore((state) => selectDraftAgentProfile(state, workspaceKey));
  const { applyProfile, confirmation } = useApplyAgentProfile({
    workspaceKey,
    draftMode,
    draftPlanEnabled,
    modelSelectionView,
    onSelectModel,
    ...(onSelectThought ? { onSelectThought } : {}),
    onSwitchMode,
  });
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState<AgentProfileMenuItem[]>([]);
  const [dotItem, setDotItem] = useState<AgentProfileMenuItem | null>(null);
  const [loadState, setLoadState] = useState<"idle" | "loading" | "loaded" | "failed">("idle");
  const [loadError, setLoadError] = useState<string | null>(null);
  const builtIns = useMemo(
    () => builtInAgentProfileItems((descriptor, values) => intl.formatMessage(descriptor, values)),
    [intl],
  );
  const selectedId = chosen?.profileId ?? DEFAULT_MAIN_AGENT_PROFILE_ID;
  // The default profile shows only its icon (specs/composer-controls.md).
  const showLabel = selectedId !== DEFAULT_MAIN_AGENT_PROFILE_ID;
  const selectedName =
    chosen?.profileName ?? builtIns.find((item) => item.id === selectedId)?.name ?? selectedId;

  const loadCustomProfiles = useCallback(() => {
    // The bot of the host that runs this workspace's agent (specs/dots.md); absent when not on.
    const dotService = services?.dotService;
    if (dotService) {
      dotService
        .getDot()
        .then((view) => setDotItem(dotAgentProfileItem(view)))
        .catch((error: unknown) => {
          logger.warn("[agent-profile] Could not read the bot", { error: error instanceof Error ? error.message : String(error) });
          setDotItem(null);
        });
    }
    const subagentsService = services?.subagentsService;
    if (!subagentsService) {
      setLoadState("failed");
      setLoadError(intl.formatMessage({ id: "agentLayer.profile.unavailable" }));
      return;
    }
    setLoadState("loading");
    setLoadError(null);
    subagentsService
      .list({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        provider: ORVLET_AGENT_PROVIDER,
        mode: "allRuntimeScopes",
      })
      .then((result) => {
        setCustom(customAgentProfileItems(result.agents));
        setLoadState("loaded");
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[agent-profile] Could not list profiles", { error: message });
        setLoadError(message);
        setLoadState("failed");
      });
  }, [intl, services?.dotService, services?.subagentsService, workspaceIdentity, workspacePath]);

  const onOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (next) loadCustomProfiles();
    },
    [loadCustomProfiles],
  );

  const onChoose = useCallback(
    (id: string) => {
      const item = [...builtIns, ...(dotItem ? [dotItem] : []), ...custom].find((candidate) => candidate.id === id);
      if (item) applyProfile(item);
    },
    [applyProfile, builtIns, custom, dotItem],
  );

  const renderItem = (item: AgentProfileMenuItem) => (
    <DropdownMenuRadioItem
      key={item.id}
      value={item.id}
      data-testid={`v4-composer-agent-profile-item-${item.id}`}
      className="min-h-13 items-start gap-3 py-2"
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate">{item.name}</span>
        {item.description ? (
          <span className="line-clamp-2 text-ui-sm text-foreground-subtle">{item.description}</span>
        ) : null}
      </span>
    </DropdownMenuRadioItem>
  );

  return (
    <>
    {confirmation}
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <ControlHintTooltip
        title={`${intl.formatMessage({ id: "agentLayer.profile.trigger" }, { name: selectedName })}. ${intl.formatMessage({ id: "agentLayer.profile.hint" })}`}
        open={open ? false : undefined}
      >
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            data-testid="v4-composer-agent-profile-trigger"
            data-composer-collapse-priority={COMPOSER_COLLAPSE_PRIORITY.agentProfile}
            aria-label={intl.formatMessage(
              { id: "agentLayer.profile.accessibleName" },
              { name: selectedName },
            )}
            className={cn(
              "group/profile size-7 gap-1 rounded-lg p-0 text-ui-base data-[composer-compact=true]:w-7 data-[composer-compact=true]:px-0",
              // The default profile is icon-only; its name stays in the tooltip and accessible name.
              showLabel ? "@xl/composer:w-auto @xl/composer:px-2" : "text-foreground-subtle",
            )}
          >
            <BotIcon className="size-4" />
            {showLabel ? (
              <>
                <span className="hidden whitespace-nowrap @xl/composer:inline group-data-[composer-compact=true]/profile:hidden">
                  {intl.formatMessage({ id: "agentLayer.profile.trigger" }, { name: selectedName })}
                </span>
                <ChevronDownIcon className="hidden size-3.5 @xl/composer:block group-data-[composer-compact=true]/profile:hidden" />
              </>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent
        side="top"
        sideOffset={4}
        className="w-72"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!isCoarseTouchDevice())
            document
              .querySelector<HTMLElement>(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`)
              ?.focus();
        }}
      >
        <DropdownMenuRadioGroup value={selectedId} onValueChange={onChoose}>
          {builtIns.map(renderItem)}
          {dotItem ? renderItem(dotItem) : null}
          {custom.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "agentLayer.profile.customGroup" })}
              </DropdownMenuLabel>
              {custom.map(renderItem)}
            </>
          ) : null}
        </DropdownMenuRadioGroup>
        {loadState === "loading" ? (
          <p className="px-2 py-1.5 text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "agentLayer.profile.loading" })}
          </p>
        ) : null}
        {loadState === "failed" ? (
          <p role="alert" className="px-2 py-1.5 text-ui-sm text-warning">
            {intl.formatMessage(
              { id: "agentLayer.profile.loadFailed" },
              { message: loadError ?? "" },
            )}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );
}

export const V4ComposerAgentProfilePicker = memo(V4ComposerAgentProfilePickerImpl);
