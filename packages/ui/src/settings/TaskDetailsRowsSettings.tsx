// Settings → Appearance → Thread details card (row 3196): choose which rows the card shows, or reset them.
import { Button } from "@/components/ui/button.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { hideTaskDetailsRow, isTaskDetailsRowVisible, showTaskDetailsRow, TASK_DETAILS_ROW_LABELS, TASK_DETAILS_ROWS, type TaskDetailsRow } from "@/lib/taskDetails.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import type { AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";

export function TaskDetailsRowsSettings({ preferences }: { preferences: AppearancePreferences }) {
  const { update } = useSettings();
  const hidden = preferences.taskDetailsHiddenRows;
  const save = (next: TaskDetailsRow[]) =>
    void writeAppearancePatch(preferences, { taskDetailsHiddenRows: next }, {
      apply: () => undefined,
      persist: (stored) => update({ appearancePreferences: stored }),
      onError: (error) => logger.warn("[appearance] could not save the thread details rows", error),
    });
  return (
    <SettingsSubsection title="Task details card" description="The card that opens when you hover a task in the sidebar. You can also right-click a row in the card to hide it. A row appears only when the task has something to show.">
      {TASK_DETAILS_ROWS.map((row) => (
        <SwitchRow
          key={row}
          label={TASK_DETAILS_ROW_LABELS[row]}
          description={`Show the ${TASK_DETAILS_ROW_LABELS[row].toLowerCase()} row.`}
          checked={isTaskDetailsRowVisible(hidden, row)}
          testId={`task-details-row-${row}`}
          onChange={(checked) => save(checked ? showTaskDetailsRow(hidden, row) : hideTaskDetailsRow(hidden, row))}
        />
      ))}
      <SettingsRow label="Reset rows" description="Show every row again." control={<Button size="sm" variant="ghost" data-testid="task-details-reset" disabled={hidden.length === 0} onClick={() => save([])}>Reset</Button>} />
    </SettingsSubsection>
  );
}
