// Row 3150. Settings → Appearance → Display detail: panel animation, prompt and terminal fonts, code
// wrapping and font smoothing. Each value is stored with the other appearance preferences, on this device.
import { useCallback } from "react";
import {
  CODE_FONTS,
  FONT_SMOOTHING_MODES,
  PANEL_ANIMATION_MAX_MS,
  PANEL_ANIMATION_MIN_MS,
  SESSION_INFO_ROWS,
  type AppearancePreferences,
  type CodeFont,
  type FontSmoothing,
  type PromptFont,
  type SurfaceStyle,
} from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { logger } from "@/logger.js";
import { useLocalFonts } from "@/hooks/useLocalFonts.js";
import { appearanceFontOptions } from "@/settings/appearanceFontOptions.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

const FONT_LABELS: Record<string, string> = {
  system: "Follow code font",
  menlo: "Menlo",
  "cascadia-code": "Cascadia Code (if installed)",
  courier: "Courier New",
};
const SMOOTHING_LABELS: Record<FontSmoothing, string> = { auto: "System default", antialiased: "Antialiased (lighter)", subpixel: "Subpixel" };

export function DisplayDetailAppearanceSettings({ preferences }: { preferences: AppearancePreferences }) {
  const localFaces = useLocalFonts();
  const terminalFonts = appearanceFontOptions(
    CODE_FONTS, preferences.terminalFont ?? "system", localFaces, (id) => FONT_LABELS[id] ?? id,
  );
  const { update } = useSettings();
  const setValues = useCallback(
    (patch: Partial<AppearancePreferences>) => {
      void writeAppearancePatch(preferences, patch, {
        apply: (stored) => {
          storeAppearancePreferences(stored);
          applyAppearancePreferences(stored);
        },
        persist: (stored) => update({ appearancePreferences: stored }),
        onError: (error) => logger.warn("[appearance] could not save appearance preferences", error),
      });
    },
    [preferences, update],
  );
  return (
    <SettingsSubsection
      title="Display detail"
      description="Fine-tune surface translucency, animation, fonts and wrapping. These apply to this device only."
    >
      <SettingsRow
        label="Surface style"
        description="Solid keeps crisp opaque surfaces. Glass enables translucent vibrancy on sidebar and window chrome."
        control={
          <SegmentedControl
            label="Surface style"
            value={preferences.surfaceStyle ?? "solid"}
            onValueChange={(value) =>
              setValues({ surfaceStyle: value === "glass" ? ("glass" satisfies SurfaceStyle) : undefined })
            }
            options={[
              { value: "solid", label: "Solid", testId: "settings-appearance-surface-solid" },
              { value: "glass", label: "Glass", testId: "settings-appearance-surface-glass" },
            ]}
          />
        }
      />
      <SettingsRow
        label="Panel animation"
        description="How long panels take to open and close. 0 turns the animation off. Ignored when Reduce motion is on."
        control={
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={PANEL_ANIMATION_MIN_MS}
              max={PANEL_ANIMATION_MAX_MS}
              step={20}
              value={preferences.panelAnimationMs ?? 200}
              aria-label="Panel animation duration"
              data-testid="settings-appearance-panel-animation"
              className="h-1.5 w-40 cursor-pointer accent-[var(--color-primary)]"
              onChange={(event) => setValues({ panelAnimationMs: Number(event.currentTarget.value) })}
            />
            <span className="w-16 text-right text-ui-base tabular-nums text-foreground" data-testid="settings-appearance-panel-animation-value">
              {preferences.panelAnimationMs === undefined ? "Default" : `${preferences.panelAnimationMs} ms`}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={preferences.panelAnimationMs === undefined}
              data-testid="settings-appearance-panel-animation-reset"
              onClick={() => setValues({ panelAnimationMs: undefined })}
            >
              Reset
            </Button>
          </div>
        }
      />
      <SettingsRow
        label="Prompt font"
        description="The font of the message box."
        control={
          <Select
            value={preferences.promptFont ?? "interface"}
            onValueChange={(value) => setValues({ promptFont: value === "code" ? ("code" satisfies PromptFont) : undefined })}
          >
            <SelectTrigger aria-label="Prompt font" className="w-64" data-testid="settings-appearance-prompt-font">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="interface">Interface font</SelectItem>
              <SelectItem value="code">Code font</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Terminal font"
        description="Override the font inherited from Code font or the terminal profile."
        control={
          <Select
            value={preferences.terminalFont ?? "system"}
            onValueChange={(value) => setValues({ terminalFont: value === "system" ? undefined : (value as CodeFont) })}
          >
            <SelectTrigger aria-label="Terminal font" className="w-64" data-testid="settings-appearance-terminal-font">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {terminalFonts.map(({ id, label, disabled }) => (
                <SelectItem key={id} value={id} disabled={disabled}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SwitchRow
        label="Code ligatures"
        description="Allow coding fonts such as Fira Code to combine character sequences in code text."
        checked={preferences.codeLigatures !== false}
        testId="settings-appearance-code-ligatures"
        onChange={(checked) => setValues({ codeLigatures: checked })}
      />
      <SwitchRow
        label="Wrap long lines in code and diffs"
        description="Off keeps each line on one row and scrolls sideways."
        checked={preferences.codeWordWrap === true}
        testId="settings-appearance-code-wrap"
        onChange={(checked) => setValues({ codeWordWrap: checked })}
      />
      <SettingsRow
        label="Task details card rows"
        description="Choose which rows the Task details card shows in chat. You can also hide a row from its own context menu."
        controlLayout="stacked"
        control={
          <div className="w-full space-y-2" data-testid="settings-appearance-details-rows">
            <div className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
              {SESSION_INFO_ROWS.map((row) => (
                <label key={row.id} className="flex items-center gap-2 text-ui-sm">
                  <input
                    type="checkbox"
                    data-testid={`settings-appearance-details-row-${row.id}`}
                    checked={!(preferences.sessionInfoHiddenRows ?? []).includes(row.id)}
                    onChange={(event) => {
                      const hidden = new Set(preferences.sessionInfoHiddenRows ?? []);
                      if (event.currentTarget.checked) hidden.delete(row.id);
                      else hidden.add(row.id);
                      setValues({ sessionInfoHiddenRows: hidden.size > 0 ? [...hidden] : undefined });
                    }}
                  />
                  {row.label}
                </label>
              ))}
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={(preferences.sessionInfoHiddenRows ?? []).length === 0}
              data-testid="settings-appearance-details-reset"
              onClick={() => setValues({ sessionInfoHiddenRows: undefined })}
            >
              Reset rows
            </Button>
          </div>
        }
      />
      <SwitchRow
        label="Render math"
        description={"Typeset LaTeX such as $x^2$, $$...$$, \\(...\\) and \\[...\\] in chat and previews. Code stays as written."}
        checked={preferences.renderMath !== false}
        testId="settings-appearance-render-math"
        onChange={(checked) => setValues({ renderMath: checked ? undefined : false })}
      />
      <SettingsRow
        label="Font smoothing"
        description="Changes how text edges are drawn."
        control={
          <Select
            value={preferences.fontSmoothing ?? "auto"}
            onValueChange={(value) => setValues({ fontSmoothing: value === "auto" ? undefined : (value as FontSmoothing) })}
          >
            <SelectTrigger aria-label="Font smoothing" className="w-64" data-testid="settings-appearance-font-smoothing">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FONT_SMOOTHING_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {SMOOTHING_LABELS[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </SettingsSubsection>
  );
}
