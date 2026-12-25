import type { UiLocale } from "@orvlet/contracts";
import {
DEFAULT_LOCALE,
detectLocale,
isSupportedLocale,
isUiLocale,
resolveLocale,
SUPPORTED_LOCALES,
} from "./locale.js";
import { enUS } from "./locales/en-US.js";
import type { OrvletCopy } from "./types.js";

export type { LocaleDetectionInput } from "./locale.js";
export type { CliCopy,SupportedLocale,TuiCopy,UiLocale,OrvletCopy } from "./types.js";
export {
DEFAULT_LOCALE,detectLocale,
isSupportedLocale,
isUiLocale,
resolveLocale,SUPPORTED_LOCALES
};

/** Legacy locale inputs are accepted, but only one English catalog is shipped. */
export function getOrvletCopy(_locale?: UiLocale | string, _detected?: string | null): OrvletCopy {
  return enUS;
}
