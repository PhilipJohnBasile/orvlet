import { CRON_DEFAULT_GROUP_ID, OFF_PEAK_DEFAULT_GROUP_ID } from "@orvlet/shared";

/** Internal title the retired idle-time feature stored for its collection. */
const LEGACY_OFF_PEAK_STORED_TITLE = "off-peak";

/**
 * Display title of a collection. Scheduled always uses its interface name. The legacy idle-time collection
 * is an ordinary collection: it keeps a readable name only while its stored title is still the internal value,
 * so a user rename wins.
 */
function getTaskGroupDisplayTitle(
  group: { id: string; title: string },
  localizedSystemTitles: { cron: string; offPeak: string },
): string {
  if (group.id === CRON_DEFAULT_GROUP_ID) return localizedSystemTitles.cron;
  if (group.id === OFF_PEAK_DEFAULT_GROUP_ID && group.title === LEGACY_OFF_PEAK_STORED_TITLE) {
    return localizedSystemTitles.offPeak;
  }
  return group.title;
}

export { getTaskGroupDisplayTitle };
