// Keeps the draft profile store's default agent in step with Settings → Agent behavior → Default
// agent for new tasks (specs/agent-profiles.md). The setting is the single owner; the store only
// mirrors it for drafts without an explicit choice.
import { useEffect } from "react";
import {
  DOT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  resolveDefaultAgentProfileSetting,
} from "@orvlet/shared/agent-profiles";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  useDraftAgentProfileStore,
  type DraftAgentProfileEntry,
} from "@/store/draftAgentProfileStore.js";

export function resolveDefaultAgentProfileEntry(
  setting: unknown,
  orchestratorName: string,
): DraftAgentProfileEntry | null {
  const resolved = resolveDefaultAgentProfileSetting(setting);
  if (resolved === ORCHESTRATOR_MAIN_AGENT_PROFILE_ID) {
    return { profileId: ORCHESTRATOR_MAIN_AGENT_PROFILE_ID, profileName: orchestratorName };
  }
  if (resolved === DOT_MAIN_AGENT_PROFILE_ID) {
    return { profileId: DOT_MAIN_AGENT_PROFILE_ID, profileName: "Bot" };
  }
  return null;
}

export function useSyncDefaultAgentProfile(setting: unknown): void {
  const { intl } = useOrvletIntl();
  const setDefault = useDraftAgentProfileStore((state) => state.setDefault);
  const orchestratorName = intl.formatMessage({ id: "agentLayer.profile.orchestrator" });
  useEffect(() => {
    setDefault(resolveDefaultAgentProfileEntry(setting, orchestratorName));
  }, [orchestratorName, setDefault, setting]);
}
