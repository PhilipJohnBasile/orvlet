import { useMemo, useState } from "react";
import { TriangleAlert } from "lucide-react";
import {
  THEME_APPEARANCES, checkThemeContrast, resolveThemeTokens, type ThemeAppearance, type UserColorTheme,
} from "@orvlet/shared/color-themes";
import { checkThemeInputBorder, checkThemeLegibility } from "@orvlet/shared/color-themes-legibility";
import { Tabs, TabsContent } from "@/components/ui/tabs.js";
import { ThemePreviewTabs } from "@/settings/ThemePreviewTabs.js";
import { ThemeWorkspaceMiniature } from "@/settings/ThemeWorkspaceMiniature.js";

export function CustomThemeDraftPreview({
  theme, appearance, increasedContrast,
}: { theme: UserColorTheme; appearance: ThemeAppearance; increasedContrast: boolean }) {
  const [preview, setPreview] = useState<ThemeAppearance>();
  const mode = preview ?? appearance;
  const previews = useMemo(() => THEME_APPEARANCES.map((app) => {
    const tokens = resolveThemeTokens("custom", theme, app);
    const input = checkThemeInputBorder(tokens, app);
    return {
      appearance: app,
      tokens,
      warnings: [
        ...checkThemeContrast(tokens, app),
        ...checkThemeLegibility(tokens, app, increasedContrast ? "aaa" : "aa"),
        ...(input ? [input] : []),
      ],
    };
  }), [theme, increasedContrast]);
  const warnings = previews.flatMap((item) => item.warnings);
  return (
    <>
      <Tabs value={mode} onValueChange={(value) => setPreview(value as ThemeAppearance)} className="gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-base font-medium text-foreground">{theme.name} preview</span>
          <ThemePreviewTabs label="Draft preview appearance" />
        </div>
        {previews.map((item) => (
          <TabsContent key={item.appearance} value={item.appearance} className="max-w-xl space-y-1.5">
            {item.appearance === "dim" && !theme.dim ? (
              <p className="text-ui-sm text-foreground-subtle">Synthesized Dim palette</p>
            ) : !theme[item.appearance] ? (
              <p className="text-ui-sm text-foreground-subtle">Default {item.appearance} palette</p>
            ) : null}
            <div data-testid="settings-custom-theme-preview" data-theme-appearance={item.appearance}>
              <ThemeWorkspaceMiniature tokens={item.tokens} appearance={item.appearance} showAnsi />
            </div>
          </TabsContent>
        ))}
      </Tabs>
      {warnings.length > 0 ? (
        <ul className="flex flex-col gap-1" data-testid="settings-custom-theme-warnings">
          {warnings.map((warning) => (
            <li key={warning.message} className="flex items-center gap-1.5 text-ui-sm text-warning">
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
              {warning.message}
            </li>
          ))}
        </ul>
      ) : <p className="text-ui-sm text-foreground-subtle">Contrast checks passed in Light, Dim, and Dark.</p>}
    </>
  );
}
