// Automations page tab memory: recorded in sessionStorage, following the
// settingsNavigation.ts last-section precedent — returning from the detail
// page or a dialog restores the "workflow" tab. After the center moved to a
// cross-project view, the page no longer depends on the active project: one
// app-level key, no workspaceKey. Not stored in Zustand, not broadcast
// through the window.
import type { AutomationsPageTab } from "@/settings/saved-workflows/AutomationsPageTitleSwitch.js";

const STORAGE_KEY = "orvlet-automations-page-tab";

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

export function readAutomationsPageTab(): AutomationsPageTab {
  try {
    const value = storage()?.getItem(STORAGE_KEY);
    return value === "workflow" ? "workflow" : "automation";
  } catch {
    return "automation";
  }
}

export function writeAutomationsPageTab(tab: AutomationsPageTab): void {
  try {
    storage()?.setItem(STORAGE_KEY, tab);
  } catch {
    // sessionStorage Unavailable (Privacy Models) / Quota) don’t remember; the next time you open back to the default tag, does not affect the function.
  }
}
