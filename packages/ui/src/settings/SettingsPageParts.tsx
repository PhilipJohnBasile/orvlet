import type { CSSProperties, ReactNode } from "react";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import { CodeBlock } from "@/components/ai-elements/code-block.js";
import { CODE_PREVIEW_THEME_OPTIONS, SETTINGS_PREVIEW_CODE } from "@/lib/codePreviewPreferences.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";

/**
 * Settings shares the same content column as other same-level management pages in the window frame.
 * Automations has its own shell on each page, plus padding, which makes its title start,
 * top baseline and content width inconsistent with Skills and other Settings pages.
 */
export const SETTINGS_FRAME_CONTENT_CLASSNAME =
  "w-full max-w-4xl px-4 pb-8 pt-0 lg:px-8 lg:pb-10";

export function ThemeSelect({
  value,
  onValueChange,
}: {
  value: BundledTheme;
  onValueChange: (value: BundledTheme) => void;
}) {
  return (
    <Select value={value} onValueChange={(nextValue) => onValueChange(nextValue as BundledTheme)}>
      <SelectTrigger size="lg" className="w-56 min-w-0 justify-between">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {CODE_PREVIEW_THEME_OPTIONS.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ThemePreviewCard({
  mode,
  title,
  themeName,
  theme,
  isActive,
  showLineNumbers,
  wrapLongLines,
  fontSizePx,
}: {
  mode: "light" | "dark";
  title: string;
  themeName: string;
  theme: BundledTheme;
  isActive: boolean;
  showLineNumbers: boolean;
  wrapLongLines: boolean;
  fontSizePx: number;
}) {
  const { intl } = useOrvletIntl();
  const previewSurfaceClassName = mode === "light" ? "ring-1 ring-black/5" : "ring-1 ring-white/8";
  const previewThemeStyle = {
    "--color-background": mode === "light" ? "#f8f8f8" : "#161616",
    "--color-card": mode === "light" ? "#f8f8f8" : "#161616",
    "--color-foreground": mode === "light" ? "#0d0d0d" : "#ffffff",
  } as CSSProperties;

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div>
          <div className="text-ui-base font-semibold text-foreground">{title}</div>
          <div className="text-ui-base text-foreground-subtle">{themeName}</div>
        </div>
        <span
          className={`rounded-md px-2.5 py-1 text-ui-xs font-medium ${
            isActive ? "bg-selected text-foreground" : "bg-surface text-foreground-subtle"
          }`}
        >
          {intl.formatMessage({
            id: isActive ? "settings.previewBadge.active" : `settings.previewBadge.${mode}`,
          })}
        </span>
      </div>
      <div className="p-2">
        <CodeBlock
          code={SETTINGS_PREVIEW_CODE}
          language="typescript"
          theme={theme}
          useOrvletCodeTheme={false}
          showLineNumbers={showLineNumbers}
          wrapLongLines={wrapLongLines}
          fontSizePx={fontSizePx}
          // Light/Dark Preview It is a preview target topic, not to inherit the current application topic background token.
          // CodeBlock Inside will be @pierre/diffs The background is displayed card, Fixed at the same time background/card.
          className={`overflow-hidden border-0 bg-background ${previewSurfaceClassName}`}
          style={previewThemeStyle}
        />
      </div>
    </div>
  );
}

/**
 * Controls that need a full line of their own: a multi-line editor anywhere, and a text field in a
 * wide row. They move below the label instead of being squeezed into the trailing column.
 */
const FULL_LINE_CONTROL_CLASSNAME = "has-[textarea]:ml-0 has-[textarea]:basis-full";
const FULL_LINE_WIDE_CONTROL_CLASSNAME =
  "has-[input:not([type]),input[type=text],input[type=search],input[type=url],input[type=email]]:ml-0 has-[input:not([type]),input[type=text],input[type=search],input[type=url],input[type=email]]:basis-full";

/**
 * One settings row: label and description on the left, the control trailing on the right.
 *
 * The control keeps its natural width (at least 12rem, or 17.5rem for `wide`), so long values
 * and labels are never clipped. When the control does not fit beside a readable label it wraps to
 * its own line, still right-aligned, so every trailing control in a card shares the same right
 * inset. `stacked` always puts the control on its own full-width line below the label, for
 * editors such as "text field + Save".
 */
export function SettingsRow({
  label,
  description,
  control,
  detail,
  controlLayout = "default",
  disabled = false,
}: {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  detail?: ReactNode;
  controlLayout?: "default" | "compact" | "wide" | "stacked";
  /** Disabled rows weaken text only; the control keeps its shape and border (DESIGN.md). */
  disabled?: boolean;
}) {
  const stacked = controlLayout === "stacked";
  return (
    <div className="border-t border-border py-2.5 first:border-t-0" data-settings-row={controlLayout}>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className={cn("min-w-0", stacked ? "basis-full" : "flex-[1_1_16rem]")}>
          <div className={cn("text-ui-base font-medium", disabled ? "text-foreground-subtlest" : "text-foreground")}>{label}</div>
          {description ? (
            <div className={cn("mt-1 max-w-[70ch] text-ui-sm leading-5", disabled ? "text-foreground-subtlest" : "text-foreground-subtle")}>{description}</div>
          ) : null}
        </div>
        <div
          data-settings-row-control=""
          className={cn(
            "flex min-w-0 max-w-full flex-none flex-wrap items-center gap-2",
            stacked
              ? "basis-full justify-start"
              : cn(
                  "ml-auto justify-end",
                  controlLayout === "wide"
                    ? "min-w-[min(17.5rem,100%)]"
                    : controlLayout === "compact"
                      ? undefined
                      : "min-w-[min(12rem,100%)]",
                  FULL_LINE_CONTROL_CLASSNAME,
                  controlLayout === "wide" && FULL_LINE_WIDE_CONTROL_CLASSNAME,
                ),
          )}
        >
          {controlLayout === "wide" ? detail : null}
          {control}
        </div>
      </div>
      {detail && controlLayout !== "wide" ? <div className="mt-3">{detail}</div> : null}
    </div>
  );
}

export function SettingsGroupCard({ children }: { children: ReactNode }) {
  return (
    // Hairline rows, no framed card (DESIGN.md "Shell and pages"): the section heading, then rows between 1px rules.
    // Only a top rule: stacked groups would otherwise draw two lines where one group ends and the next begins.
    <div data-slot="settings-group" className="min-w-0 border-t border-border">
      {children}
    </div>
  );
}

export function SettingsBadge({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-md bg-surface px-2.5 py-1 text-ui-base font-medium text-foreground-subtle">
      {children}
    </span>
  );
}

export function getThemeOptionLabel(value: BundledTheme): string {
  return CODE_PREVIEW_THEME_OPTIONS.find((option) => option.value === value)?.label ?? value;
}
