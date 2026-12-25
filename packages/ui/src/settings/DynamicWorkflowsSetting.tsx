import { TID_SETTINGS_DYNAMIC_WORKFLOWS_SWITCH } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

/**
 * Settings → Subagents → Workflows: "Allow dynamic workflows" (`dynamicWorkflowsEnabled`, on by
 * default). Off hides `/workflow`, the workflow tools and the workflow skill
 * (specs/dynamic-workflows.md, "Availability").
 */
export function DynamicWorkflowsSetting() {
  const { settings, update } = useSettings();
  const enabled = settings ? settings.dynamicWorkflowsEnabled !== false : true;

  const save = async (checked: boolean) => {
    try {
      await update({ dynamicWorkflowsEnabled: checked });
    } catch (error) {
      logger.warn("[dynamic-workflows] settings update failed", error);
      toast("Could not save the dynamic workflows setting.", { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection
      title="Workflows"
      description="A dynamic workflow is a script the agent writes to coordinate several subagents. Start one with /workflow."
    >
      <SwitchRow
        label="Allow dynamic workflows"
        description="Each workflow asks for your confirmation before it runs. Off hides /workflow, the workflow tools and the workflow skill; conversations that are already open keep their tools until you reopen them."
        checked={enabled}
        disabled={!settings}
        testId={TID_SETTINGS_DYNAMIC_WORKFLOWS_SWITCH}
        onChange={save}
      />
    </SettingsSubsection>
  );
}
