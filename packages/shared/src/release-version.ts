/** Validated public calendar identity; pure metadata with no build-clock dependency. */
export function parseCalendarReleaseVersion(value: string): {
  components: [number, number, number, number];
  bundleShortVersion: string;
  buildVersion: string;
} | null {
  const match = /^([1-9]\d{3})\.([1-9]\d?)\.([1-9]\d?)\.([1-9]\d{0,3})$/u.exec(value);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return {
    components: [year, month, day, Number(match[4])],
    bundleShortVersion: `${year}.${month}.${day}`,
    buildVersion: match[4]!,
  };
}
