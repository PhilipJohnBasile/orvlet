// Settings → Agent behavior (specs/settings-structure.md): the default agent for new tasks
// (specs/agent-profiles.md), magic keywords (specs/magic-keywords.md), stream rules
// (specs/stream-rules.md) and prompt templates (specs/prompt-templates.md).
import { useEffect, useState } from "react";
import {
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  DOT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  resolveDefaultAgentProfileSetting,
} from "@orvlet/shared/agent-profiles";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useDotService } from "@/hooks/useDot.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSegmentedTabs } from "@/settings/SettingsSegmentedTabs.js";
import { MagicKeywordsSettings } from "@/settings/agent-behavior/MagicKeywordsSettings.js";
import { PromptTemplatesSettings } from "@/settings/agent-behavior/PromptTemplatesSettings.js";
import { StreamRulesSettings } from "@/settings/agent-behavior/StreamRulesSettings.js";
import { AutoCompactSettings } from "@/settings/agent-behavior/AutoCompactSettings.js";
import { PromptSuggestionSettings } from "@/settings/agent-behavior/PromptSuggestionSettings.js";
import { DesignGateSetting } from "@/settings/agent-behavior/DesignGateSetting.js";
import { SubagentLimitsSettings } from "@/settings/agent-behavior/SubagentLimitsSettings.js";
import { SecondLookSettings } from "@/settings/agent-behavior/SecondLookSettings.js";
import { SystemPromptProfileSettings } from "@/settings/agent-behavior/SystemPromptProfileSettings.js";

function DefaultAgentSetting() {
  const { settings, update } = useSettings();
  const dotService = useDotService();
  const [dotAvailabilityState, setDotAvailabilityState] = useState(() => ({
    service: dotService,
    available: false,
    known: !dotService,
  }));
  const currentDotAvailability =
    dotAvailabilityState.service === dotService
      ? dotAvailabilityState
      : { service: dotService, available: false, known: !dotService };
  const dotAvailable = currentDotAvailability.available;
  const dotAvailabilityKnown = currentDotAvailability.known;
  const value = resolveDefaultAgentProfileSetting(settings?.defaultAgentProfileId);
  const dotDefaultUnavailable =
    value === DOT_MAIN_AGENT_PROFILE_ID && dotAvailabilityKnown && !dotAvailable;

  useEffect(() => {
    if (!dotService) return;

    let active = true;
    let observedChange = false;
    const updateAvailability = (view: Awaited<ReturnType<typeof dotService.getDot>>) => {
      if (!active) return;
      setDotAvailabilityState({
        service: dotService,
        available: Boolean(view.settings?.enabled && !view.error),
        known: true,
      });
    };
    const subscription = dotService.onDidChangeDot((view) => {
      observedChange = true;
      updateAvailability(view);
    });
    void dotService
      .getDot()
      .then((view) => {
        if (!observedChange) updateAvailability(view);
      })
      .catch(() => {
        if (!active || observedChange) return;
        setDotAvailabilityState({ service: dotService, available: false, known: true });
      });
    return () => {
      active = false;
      subscription.dispose();
    };
  }, [dotService]);
  return (
    <SettingsSubsection title="Default agent">
      <SettingsRow
        label="Default agent for new tasks"
        description={
          dotDefaultUnavailable
            ? "Bot is the saved default but is unavailable. Set up and turn on Bot, or choose another default. Tasks that inherit Bot are refused until it is available."
            : "The Orchestrator routes each request to a plain answer, direct work, the Explore subagent or the research or teamwork workflow, and says why. It never changes the permission mode; workflows still ask for confirmation. Bot is available only when set up and on."
        }
        control={
          <Select
            value={value}
            onValueChange={(nextValue) => {
              const next = resolveDefaultAgentProfileSetting(nextValue);
              void update({ defaultAgentProfileId: next }).catch((error: unknown) =>
                toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" }),
              );
            }}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label="Default agent for new tasks"
              data-testid="settings-default-agent"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT_MAIN_AGENT_PROFILE_ID}>Default</SelectItem>
              <SelectItem value={ORCHESTRATOR_MAIN_AGENT_PROFILE_ID}>Orchestrator</SelectItem>
              <SelectItem value={DOT_MAIN_AGENT_PROFILE_ID} disabled={!dotAvailable}>
                {dotAvailable
                  ? "Bot"
                  : dotAvailabilityKnown
                    ? "Bot (unavailable)"
                    : "Bot (checking availability…)"}
              </SelectItem>
            </SelectContent>
          </Select>
        }
      />
    </SettingsSubsection>
  );
}

type AgentBehaviorTab = "general" | "keywords" | "streamRules" | "promptTemplates";

const AGENT_BEHAVIOR_TABS: ReadonlyArray<{ label: string; value: AgentBehaviorTab }> = [
  { label: "General", value: "general" },
  { label: "Magic keywords", value: "keywords" },
  { label: "Stream rules", value: "streamRules" },
  { label: "Prompt templates", value: "promptTemplates" },
];

export function AgentBehaviorSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  // One group at a time keeps the page short; each tab holds the same settings as before.
  const [tab, setTab] = useState<AgentBehaviorTab>("general");
  return (
    <div className="space-y-6" data-testid="settings-agent-behavior">
      <SettingsSegmentedTabs variant="flat" items={AGENT_BEHAVIOR_TABS} value={tab} onValueChange={setTab} />
      {tab === "general" ? (
        <div className="space-y-8">
          <DefaultAgentSetting />
          <SystemPromptProfileSettings />
          <AutoCompactSettings />
          <PromptSuggestionSettings />
          <SecondLookSettings workspacePath={workspacePath ?? null} workspaceIdentity={workspaceIdentity ?? null} />
          <DesignGateSetting />
          <SubagentLimitsSettings workspacePath={workspacePath ?? null} workspaceIdentity={workspaceIdentity ?? null} />
        </div>
      ) : null}
      {tab === "keywords" ? <MagicKeywordsSettings /> : null}
      {tab === "streamRules" ? (
        <div className="space-y-8">
          <StreamRulesSettings
            {...(workspacePath ? { workspacePath } : {})}
            {...(workspaceIdentity ? { workspaceIdentity } : {})}
          />
        </div>
      ) : null}
      {tab === "promptTemplates" ? <PromptTemplatesSettings /> : null}
    </div>
  );
}
