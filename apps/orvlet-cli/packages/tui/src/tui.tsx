import { CliRenderEvents, createCliRenderer, type CliRenderer } from "@mbears/opentui-core";
import { DEFAULT_TUI_LOOK, type UiThemeMode } from "@orvlet/contracts";
import { createRoot } from "@mbears/opentui-react";
import { getOrvletCopy } from "@orvlet/i18n";
import React from "react";
import { TuiMarkdownGraphicsProvider } from "./app-markdown-graphics.js";
import { createProcessTuiSuspendEnvironment, createTuiSuspend } from "./tui-suspend.js";
import { TuiApp } from "./app.js";
import { EMPTY_TUI_STARTUP_DRAFT, TuiStartupScreen, type TuiStartupDraft } from "./app-startup.js";
import { createSelectionCopyHandler, hasCopyableSelectionText } from "./app-copy.js";
import {
  activeTuiTheme,
  resolveTuiColorDepth,
  resolveTuiThemeMode,
  setActiveTuiColorDepth,
  setActiveTuiLook,
  setActiveTuiThemeMode,
} from "./theme/index.js";
import { resolveInitialTerminalThemeMode } from "./theme/terminal.js";
import { queryTerminalGraphics, type TerminalGraphics } from "./terminal-graphics.js";
import type { TuiOptions } from "./types.js";

/** One startup graphics query, before the renderer owns the terminal (specs/tui.md). Never throws. */
async function queryStartupTerminalGraphics(options: TuiOptions): Promise<TerminalGraphics> {
  try {
    options.stdin.setRawMode?.(true);
    try {
      return await queryTerminalGraphics({ stdin: options.stdin, stdout: options.stdout });
    } finally {
      options.stdin.setRawMode?.(false);
    }
  } catch {
    return "none";
  }
}

export const runTui = async (options: TuiOptions): Promise<number> => {
  if (!options.stdin.isTTY || !options.stdout.isTTY) {
    const copy = getOrvletCopy(options.locale);
    options.stderr.write(`${copy.tui.terminal.requiresInteractive}\n`);
    return 1;
  }

  // Ask the terminal about image graphics once (150 ms), before the alternate screen opens.
  options = { ...options, queriedTerminalGraphics: await queryStartupTerminalGraphics(options) };

  const startupThemeMode = resolveTuiThemeMode(options.theme, null);
  setActiveTuiThemeMode(startupThemeMode);
  // The look is known before the first frame (specs/tui-retro-look.md).
  setActiveTuiColorDepth(resolveTuiColorDepth(options.terminalEnv, options.noColor));
  setActiveTuiLook(options.look ?? DEFAULT_TUI_LOOK);

  // Native setup probes before entering its screen; unsupported queries must stay off the shell.
  options.stdout.write("\x1b[?1049h");
  let renderer: CliRenderer;
  try {
    renderer = await createCliRenderer({
      backgroundColor: activeTuiTheme(startupThemeMode).background,
      autoFocus: false,
      consoleMode: "disabled",
      enableMouseMovement: true,
      exitOnCtrlC: false,
      // Session replacement can raise SIGPIPE while closing MCP pipes. OpenTUI's
      // default exit signals include it and would destroy the entire TUI.
      exitSignals: ["SIGINT", "SIGTERM", "SIGQUIT", "SIGABRT", "SIGHUP", "SIGBREAK", "SIGBUS"],
      consoleOptions: {
        keyBindings: [
          {
            action: "copy-selection",
            ctrl: true,
            name: "y",
          },
        ],
        onCopySelection: (text) => {
          if (!hasCopyableSelectionText(text) || !options.writeClipboardText) return;
          void Promise.resolve(options.writeClipboardText(text)).finally(() =>
            renderer.clearSelection(),
          );
        },
      },
      stdin: options.stdin,
      stdout: options.stdout,
      targetFps: 30,
      useMouse: true,
      screenMode: "alternate-screen",
    });
  } catch (error) {
    options.stdout.write("\x1b[?1049l");
    throw error;
  }
  return runTuiWithRenderer(options, renderer);
};

/** Renderer lifecycle shared by the interactive entrypoint and native terminal tests. */
export async function runTuiWithRenderer(options: TuiOptions, renderer: CliRenderer): Promise<number> {
  let exitCode = 0;
  let startupError: unknown;
  let destroyed = false;
  let appMounted = false;
  // Text typed on the startup screen, handed to the app once (specs/tui.md, "Typing while the TUI starts").
  let startupDraft: TuiStartupDraft = EMPTY_TUI_STARTUP_DRAFT;
  let terminalThemeMode: UiThemeMode | null = null;
  const themeModeListeners = new Set<(mode: UiThemeMode) => void>();
  // Terminal focus reports drive "notify only while unfocused" (specs/tui.md, "Notifications").
  const focusListeners = new Set<(focus: "focused" | "blurred") => void>();
  const handleFocus = () => {
    for (const listener of focusListeners) listener("focused");
  };
  const handleBlur = () => {
    for (const listener of focusListeners) listener("blurred");
  };
  renderer.on(CliRenderEvents.FOCUS, handleFocus);
  renderer.on(CliRenderEvents.BLUR, handleBlur);
  const root = createRoot(renderer);
  // Ctrl+Z: leave the screen, stop with SIGTSTP, repaint on SIGCONT (specs/tui-v537-cli-refresh.md).
  const suspendTui = createTuiSuspend(renderer, createProcessTuiSuspendEnvironment(() => destroyed));
  const onExit = (code: number) => {
    exitCode = code;
    renderer.destroy();
  };
  const handleThemeMode = (mode: UiThemeMode) => {
    if (destroyed) return;
    terminalThemeMode = mode;
    if (!appMounted) {
      const resolved = resolveTuiThemeMode(options.theme, mode);
      setActiveTuiThemeMode(resolved);
      renderer.setBackgroundColor(activeTuiTheme(resolved).background);
    }
    for (const listener of themeModeListeners) listener(mode);
  };
  renderer.on(CliRenderEvents.THEME_MODE, handleThemeMode);

  const copySelection = createSelectionCopyHandler({
    clearSelection: () => renderer.clearSelection(),
    getSelectionText: () => renderer.getSelection()?.getSelectedText(),
    writeClipboardText: options.writeClipboardText,
  });

  const renderApp = (readyOptions: TuiOptions) => {
    if (destroyed) return;
    const initialThemeMode = resolveTuiThemeMode(readyOptions.theme, terminalThemeMode);
    setActiveTuiThemeMode(initialThemeMode);
    renderer.setBackgroundColor(activeTuiTheme(initialThemeMode).background);
    appMounted = true;
    const handedDraft = startupDraft;
    startupDraft = EMPTY_TUI_STARTUP_DRAFT;
    // OpenTUI creates a new container on each render; close startup subscriptions before handoff.
    if (options.loadStartupOptions) root.unmount();
    root.render(
      React.createElement(TuiMarkdownGraphicsProvider, { port: readyOptions.markdownRasterizer, children: React.createElement(TuiApp, {
        onExit,
        options: {
          ...readyOptions,
          initialThemeMode,
          ...(handedDraft.text
            ? { initialDraft: handedDraft.text, submitInitialDraft: handedDraft.queued }
            : {}),
          setTerminalBackgroundColor: (color) => renderer.setBackgroundColor(color),
          suspendTui,
          // The editor owns the terminal while it runs: release the screen, then repaint (row 1933).
          ...(readyOptions.editDraftExternally
            ? {
                editDraftExternally: async (request: Parameters<NonNullable<TuiOptions["editDraftExternally"]>>[0]) => {
                  renderer.suspend();
                  try {
                    return await readyOptions.editDraftExternally!(request);
                  } finally {
                    if (!destroyed) renderer.resume();
                  }
                },
              }
            : {}),
          subscribeTerminalFocus: (listener) => {
            focusListeners.add(listener);
            return () => {
              focusListeners.delete(listener);
            };
          },
          writeTerminalNotification: (sequence) => {
            if (!destroyed && sequence) readyOptions.stdout.write(sequence);
          },
          subscribeThemeMode: (listener) => {
            themeModeListeners.add(listener);
            if (terminalThemeMode) listener(terminalThemeMode);
            return () => {
              themeModeListeners.delete(listener);
            };
          },
        },
        copySelection,
        hasCopyableSelection: () =>
          hasCopyableSelectionText(renderer.getSelection()?.getSelectedText()),
      }) }),
    );
  };
  const initialize = () => {
    // FRAME is emitted after native output. No runtime work can block the first paint.
    void Promise.resolve()
      .then(() => (destroyed ? undefined : options.loadStartupOptions?.()))
      .then((startup) => renderApp({ ...options, ...startup }))
      .catch((error: unknown) => {
        if (destroyed) return;
        startupError = error;
        onExit(1);
      });
  };
  const closed = new Promise<number>((resolve) => {
    renderer.once(CliRenderEvents.DESTROY, () => {
      destroyed = true;
      renderer.off(CliRenderEvents.FRAME, initialize);
      renderer.off(CliRenderEvents.THEME_MODE, handleThemeMode);
      renderer.off(CliRenderEvents.FOCUS, handleFocus);
      renderer.off(CliRenderEvents.BLUR, handleBlur);
      themeModeListeners.clear();
      focusListeners.clear();
      root.unmount();
      resolve(exitCode);
    });
  });

  if (options.loadStartupOptions) {
    renderer.once(CliRenderEvents.FRAME, initialize);
    root.render(
      React.createElement(TuiStartupScreen, {
        options,
        onExit,
        onDraftChange: (draft: TuiStartupDraft) => {
          startupDraft = draft;
        },
      }),
    );
  } else {
    renderApp(options);
  }
  // Terminal replies may take up to 600 ms. Detect concurrently and update the theme
  // through the existing subscription, rather than holding the first screen hostage.
  void resolveInitialTerminalThemeMode(renderer).then((mode) => {
    if (mode) handleThemeMode(mode);
  });

  const result = await closed;
  if (startupError) throw startupError;
  return result;
}
