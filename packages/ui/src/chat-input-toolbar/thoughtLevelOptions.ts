import type { OrvletConfigOption, OrvletProvider } from "@orvlet/shared";
import type { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getConfigOptionEntryLabel } from "@/chat-input-toolbar/display.js";

type ThoughtLevelEntry = NonNullable<OrvletConfigOption["options"]>[number];

const NO_THOUGHT_LEVEL_VALUES = new Set([
  "disabled",
  "false",
  "no",
  "none",
  "nothink",
  "no-think",
  "no_think",
  "off",
]);

const THOUGHT_LEVEL_LABEL_IDS: Record<string, string> = {
  disabled: "chat.toolbar.thoughtLevel.value.off",
  false: "chat.toolbar.thoughtLevel.value.off",
  no: "chat.toolbar.thoughtLevel.value.off",
  none: "chat.toolbar.thoughtLevel.value.off",
  nothink: "chat.toolbar.thoughtLevel.value.off",
  "no-think": "chat.toolbar.thoughtLevel.value.off",
  no_think: "chat.toolbar.thoughtLevel.value.off",
  off: "chat.toolbar.thoughtLevel.value.off",
  default: "chat.toolbar.thoughtLevel.value.default",
  enable: "chat.toolbar.thoughtLevel.value.on",
  enabled: "chat.toolbar.thoughtLevel.value.on",
  on: "chat.toolbar.thoughtLevel.value.on",
  true: "chat.toolbar.thoughtLevel.value.on",
  low: "chat.toolbar.thoughtLevel.value.low",
  minimal: "chat.toolbar.thoughtLevel.value.minimal",
  medium: "chat.toolbar.thoughtLevel.value.medium",
  high: "chat.toolbar.thoughtLevel.value.high",
  "extra-high": "chat.toolbar.thoughtLevel.value.xhigh",
  extra_high: "chat.toolbar.thoughtLevel.value.xhigh",
  xhigh: "chat.toolbar.thoughtLevel.value.xhigh",
  max: "chat.toolbar.thoughtLevel.value.max",
  ultra: "chat.toolbar.thoughtLevel.value.ultra",
};

function normalizeThoughtLevelText(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * level value → The word id; No value in the table is returned undefined (The caller shows provider their own archive name).
 * Besides the toolbar, there is also someone to say the word (the sub-agent model of the workflow), where both must check the same table.
 */
export function thoughtLevelLabelId(value: string): string | undefined {
  return THOUGHT_LEVEL_LABEL_IDS[normalizeThoughtLevelText(value)];
}

export function isNoThoughtLevel(entry: ThoughtLevelEntry): boolean {
  return NO_THOUGHT_LEVEL_VALUES.has(normalizeThoughtLevelText(entry.value));
}

/**
 * The sole entry of a model that declares exactly one reasoning level. Such a model offers
 * nothing to choose, but the composer still shows the level as a fixed state so the thinking
 * setting stays findable (specs/composer-controls.md). Returns null for adjustable (>= 2)
 * and empty level lists.
 */
export function getFixedThoughtLevelEntry(
  option: Pick<OrvletConfigOption, "type" | "options">,
): ThoughtLevelEntry | null {
  if (option.type !== "select" || !option.options || option.options.length !== 1) {
    return null;
  }
  return option.options[0] ?? null;
}

export function getNextThoughtLevelValue(
  option: Pick<OrvletConfigOption, "type" | "currentValue" | "options">,
): string | null {
  if (option.type !== "select" || !option.options || option.options.length < 2) {
    return null;
  }

  // Configuration declared archive order; the name name is only used to display and cannot change the menu or shortcut order.
  const entries = option.options;
  const currentValue = String(option.currentValue);
  const currentIndex = entries.findIndex((candidate) => candidate.value === currentValue);
  const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % entries.length;

  return entries[nextIndex]?.value ?? null;
}

export function getThoughtLevelLabel(
  intl: ReturnType<typeof useOrvletIntl>["intl"],
  provider: OrvletProvider | undefined,
  option: OrvletConfigOption,
  entry: ThoughtLevelEntry,
): string {
  const value = normalizeThoughtLevelText(entry.value);
  const labelId = Object.hasOwn(THOUGHT_LEVEL_LABEL_IDS, value)
    ? THOUGHT_LEVEL_LABEL_IDS[value]
    : undefined;
  if (labelId) {
    return intl.formatMessage({ id: labelId });
  }

  return getConfigOptionEntryLabel(intl, provider, option, entry);
}

/**
 * Trigger text for the composer reasoning control. A bare level such as "On" or "High" does not
 * say what it controls, so the trigger's visible and accessible text names the setting.
 */
export function formatThoughtLevelTriggerLabel(
  intl: Pick<ReturnType<typeof useOrvletIntl>["intl"], "formatMessage">,
  levelLabel: string,
): string {
  return intl.formatMessage({ id: "chat.toolbar.thoughtLevel.trigger" }, { level: levelLabel });
}

/** Accessible name / tooltip of the fixed state: the level, plus why there is nothing to adjust. */
export function formatFixedThoughtLevelLabel(
  intl: Pick<ReturnType<typeof useOrvletIntl>["intl"], "formatMessage">,
  levelLabel: string,
): string {
  return intl.formatMessage({ id: "chat.toolbar.thoughtLevel.fixedLabel" }, { level: levelLabel });
}
