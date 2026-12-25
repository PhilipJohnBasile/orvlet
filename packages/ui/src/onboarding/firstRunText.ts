// First-run wording comes from the first-run locale module (en-US-first-run.ts). Components read it
// through the window's intl (`useFirstRunText`); the pure helpers that build download and source lines
// outside React read the same messages through `firstRunText`, with the same `{name}` substitution.
import { useMemo } from "react";
import firstRunMessages from "@/i18n/locales/en-US-first-run.js";
import { useOptionalOrvletIntl } from "@/i18n/IntlProvider.js";

export type FirstRunText = (id: string, values?: Record<string, string | number>) => string;

export const firstRunText: FirstRunText = (id, values) => {
  let message = firstRunMessages[id] ?? id;
  for (const [key, value] of Object.entries(values ?? {})) message = message.replaceAll(`{${key}}`, String(value));
  return message;
};

/** The intl formatter when the dialog is inside the provider; the first-run messages directly otherwise. */
export function useFirstRunText(): FirstRunText {
  const intl = useOptionalOrvletIntl()?.intl;
  return useMemo<FirstRunText>(
    () => (intl ? (id, values) => intl.formatMessage({ id }, values) : firstRunText),
    [intl],
  );
}
