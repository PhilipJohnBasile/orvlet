import { HISTORY_NAVIGATION_UPDATE_TAG } from "./editorUpdateTags.js";

/**
 * Determine whether the SlashCommandPlugin update listener should process this editor update.
 *
 * Return false for history navigation to prevent the panel's COMMAND_PRIORITY_CRITICAL key handler registration
 * and swallow the following history check key. All other updates (user input, other programmatic updates) are returned true.
 */
export function shouldSlashPanelProcessUpdate(tags: ReadonlySet<string>): boolean {
  return !tags.has(HISTORY_NAVIGATION_UPDATE_TAG);
}
