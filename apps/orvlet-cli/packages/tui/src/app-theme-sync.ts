import React from "react";
import {
  activeTuiTheme,
  resolveTuiColorDepth,
  resolveTuiThemeMode,
  setActiveTuiColorDepth,
  setActiveTuiThemeMode,
} from "./theme/index.js";
import type { TuiOptions } from "./types.js";

export function useTuiThemeSync(options: TuiOptions): void {
  // Colour depth is a property of this screen's terminal (specs/tui-retro-look.md).
  setActiveTuiColorDepth(resolveTuiColorDepth(options.terminalEnv, options.noColor));
  const [terminalThemeMode, setTerminalThemeMode] = React.useState(options.initialThemeMode);
  const resolvedThemeMode = resolveTuiThemeMode(options.theme, terminalThemeMode);
  setActiveTuiThemeMode(resolvedThemeMode);

  React.useEffect(() => options.subscribeThemeMode?.(setTerminalThemeMode), [options]);

  React.useEffect(() => {
    options.setTerminalBackgroundColor?.(activeTuiTheme(resolvedThemeMode).background);
  }, [options, resolvedThemeMode]);
}
