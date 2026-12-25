/** Pure rules for the sidebar "Schedules" entry (specs/ui-in-context-settings.md, P5-1). */

export const SCHEDULES_ENTRY_LABEL = "Schedules";

export interface SchedulesSidebarEntryState {
  label: string;
  /** True while the Automations main view is the visible view. */
  pressed: boolean;
}

/** The entry opens the existing Automations view; it only renames the entry and mirrors active state. */
export function schedulesSidebarEntryState(options: { automationsActive: boolean }): SchedulesSidebarEntryState {
  return { label: SCHEDULES_ENTRY_LABEL, pressed: options.automationsActive };
}
