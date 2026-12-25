import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatMessageTimeLabel } from "./messageTimeLabel.js";

/** Display only a recorded instant. Never derive time from row order or the current clock. */
export function MessageTimestamp({ timestamp, label = "Created" }: {
  timestamp?: number;
  label?: "Created" | "Completed" | "Answer completed" | "Ended";
}) {
  const { intl, locale } = useOrvletIntl();
  const settings = useOptionalSettingsSnapshot();
  const format = normalizeAppearancePreferences(settings?.appearancePreferences).messageTimeFormat;
  const text = timestamp === undefined ? null : formatMessageTimeLabel(timestamp, locale, intl, Date.now(), format);
  if (!text || timestamp === undefined) return null;
  const date = new Date(timestamp);
  const full = new Intl.DateTimeFormat("en-US", {
    dateStyle: "full", timeStyle: "long",
    hourCycle: format === "system"
      ? new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle
      : format === "12-hour" ? "h12" : "h23",
  }).format(date);
  return <time dateTime={date.toISOString()} title={`${label}: ${full}`} aria-label={`${label}: ${full}`} className={label === "Created" ? "select-none text-ui-sm text-foreground-subtlest opacity-0 transition-opacity group-hover/user-row:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100" : "select-none text-ui-sm text-foreground-subtlest opacity-0 transition-opacity group-hover/turn:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"}>
    {label === "Created" ? text : `${label} ${text}`}
  </time>;
}

/** A terminal turn can finish without a text reply; its recorded end still belongs to the turn. */
export function TurnCompletionTimestamp({ header }: {
  header?: { state: string; recordedEndedAt?: number };
}) {
  if (!header || header.state === "running") return null;
  return <MessageTimestamp timestamp={header.recordedEndedAt} label={header.state === "completedSuccess" ? "Answer completed" : "Ended"} />;
}
