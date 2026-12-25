/* eslint-disable max-lines -- Terminal resize requirements and the xterm/PTY lifecycle live in the same component, avoiding races between render state, fit, and later resize. */
import { ScrollbackBudget, TERMINAL_SCROLLBACK_MAX_LINES } from "@/terminal/scrollbackBudget.js";
import { bindTerminalScrollbackMount } from "@/terminal/terminalScrollbackMount.js";
import { handleTerminalScrollbackNavigationKey } from "@/terminal/terminalScrollbackNavigation.js";
import { LOCAL_FONTS_CHANGED } from "@/lib/localFonts.js";
import { appearanceTerminalFontFamily } from "@/terminal/appearanceTerminalFont.js";
import { registerTerminalOutputReader } from "@/terminal/terminalOutputRegistry.js";
import { registerQuickOpenSelectionReader } from "@/quick-open/quickOpenModel.js";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import {
  createOsc52ClipboardProvider,
  resolveTerminalOsc52Target,
  type PendingOsc52ClipboardRequest,
} from "@/terminal/osc52ClipboardGuard.js";
import { TerminalOsc52ConsentBanner } from "@/terminal/TerminalOsc52ConsentBanner.js";
import { TerminalOsc7577ResumeBanner } from "@/terminal/TerminalOsc7577ResumeBanner.js";
import {
  buildOsc7577ResumeHandoffTarget,
  registerTerminalOsc7577Handler,
  type Osc7577ResumeHandoffTarget,
} from "@/terminal/terminalOsc7577Resume.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import type { Osc7577ResumePayload } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal as XTerm } from "@xterm/xterm";
import { QuietScrollFrame } from "@/components/ui/quiet-scroll-area.js";
import { pasteNeedsConfirmation } from "@orvlet/shared/terminal-insertion";
import { Bookmark, ClipboardPaste, Copy, MessageSquare } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { ILink, ILinkHandler, ITheme } from "@xterm/xterm";
import type { IServiceAccessor } from "@orvlet/services";
import type { IDisposable } from "@orvlet/rpc";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { isHighContrastRoot, stripDimAttribute, terminalContrastFloor } from "@/terminal/terminalContrast.js";
import { waitForTerminalFonts } from "@/terminal/terminalFontReady.js";
import { imeControlBytes } from "@/terminal/terminalImeChords.js";
import { sendTerminalInput } from "@/terminal/terminalInputWrite.js";
import { writeTerminalInitialInput } from "@/terminal/terminalInitialInput.js";
import { KittyGraphicsOverlay } from "@/terminal/kitty/kittyGraphicsOverlay.js";
import { createRafStreamBatcher } from "@/lib/rafStreamBatcher.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { normalizePowerShellReadlineRedraw } from "@/terminal/terminalDataTransform.js";
import { getHttpLinksForTerminalBufferLine } from "@/terminal/terminalLinks.js";
import { mergeTerminalTheme } from "@/terminal/terminalTheme.js";
import {
  sidePaneTerminalSessionRegistry,
  type SidePaneTerminalSessionEntry,
} from "@/terminal/sidePaneTerminalSessionRegistry.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { TerminalSearchBar, type TerminalSearchCommand } from "@/terminal/TerminalSearchBar.js";
import {
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  noteTerminalSearchKeyAction,
  registerTerminalSearchTarget,
  resolveTerminalKeyForSearch,
} from "@/terminal/terminalSearch.js";
import type { TerminalCreateResult } from "@orvlet/services";
import { TerminalBlockTracker } from "@/terminal/terminalBlockTracker.js";
import { decorateTerminalBlocks } from "@/terminal/terminalBlockDecorations.js";
import {
  createTerminalInstanceEntry,
  terminalInstanceRegistry,
  type TerminalInstanceEntry,
} from "@/terminal/terminalInstanceRegistry.js";
import { resolveTerminalWorkbenchKey } from "@/terminal/terminalWorkbenchKeys.js";
import { TerminalWorkbenchLayer } from "@/terminal/TerminalWorkbenchLayer.js";
import { copyBlock } from "@/terminal/terminalWorkbenchActions.js";
import { useWorkspaceSettleStore } from "@/store/workspaceSettleStore.js";
import { createUserInputGate, type UserInputGate } from "@/terminal/terminalUserInput.js";
import { TerminalNeedsInputBadge } from "@/terminal/TerminalNeedsInputBadge.js";
import { TerminalPasswordIndicator } from "@/terminal/TerminalPasswordIndicator.js";
import { feedTerminalPasswordInput, feedTerminalPasswordOutput, isTerminalPasswordPromptActive, pasteAsOneLine } from "@/terminal/terminalPasswordPrompt.js";
import { createPredictiveEcho, isRemoteTerminalCommand, isRemoteTerminalProgram, type PredictiveEcho } from "@/terminal/predictiveEcho.js";
import {
  acknowledgeTerminalAgentNeedsInput,
  registerTerminalAgentNotificationHandlers,
} from "@/terminal/terminalAgentNotifications.js";
import { registerTerminalProgramStatusHandler } from "@/terminal/terminalProgramStatus.js";

const DEFAULT_TERMINAL_FONT_FAMILY =
  "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, 'Cascadia Mono', 'JetBrains Mono', 'MesloLGS NF', 'Hack Nerd Font', monospace";
const terminalFontProfiles = new WeakMap<XTerm, { family: string; custom: boolean }>();
const TERMINAL_RESIZE_DRAG_THROTTLE_MS = 300;

type TerminalResizeReason = "drag" | "final" | "visible" | "init" | "observer";

type TerminalSize = {
  cols: number;
  rows: number;
};

/** The user's typing in a terminal is activity of its workspace (Settled shelf, specs/worktrees.md). */
function recordTerminalActivity(workspaceKey: string | undefined, cwd: string | undefined): void {
  const key = workspaceKey || cwd;
  if (key) useWorkspaceSettleStore.getState().recordActivity(key);
}

function normalizeTerminalFontSize(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 6 || value > 72) {
    return undefined;
  }
  return value;
}

function formatShellLabel(shell: string | null): string | null {
  if (!shell) {
    return null;
  }

  const shellParts = shell.split(/[\\/]/);
  const lastPart = shellParts[shellParts.length - 1];
  const name = lastPart?.replace(/\.exe$/i, "").toLowerCase();
  if (!name) {
    return shell;
  }
  if (name === "powershell" || name === "pwsh") {
    return "PowerShell";
  }
  return name;
}

function isHttpTerminalUrl(text: string): boolean {
  return /^https?:\/\//i.test(text);
}

/**
 * Terminal search (specs/terminal-search.md). The addon lives with the xterm instance (side-pane
 * terminals outlive their component); the mounted component registers itself as the key target.
 */
const searchAddons = new WeakMap<XTerm, SearchAddon>();
const searchKeyTargets = new WeakMap<XTerm, { isOpen: () => boolean; run: (action: "open" | "next" | "previous") => void }>();

function ensureTerminalSearchAddon(term: XTerm): SearchAddon {
  let addon = searchAddons.get(term);
  if (!addon) {
    addon = new SearchAddon({ highlightLimit: TERMINAL_SEARCH_HIGHLIGHT_LIMIT });
    term.loadAddon(addon);
    searchAddons.set(term, addon);
  }
  return addon;
}

/** ⌘F / ⌘G inside the terminal: consumed (returns true) when they belong to search. */
function handleTerminalSearchKey(term: XTerm, event: KeyboardEvent): boolean {
  if (event.type !== "keydown") return false;
  const target = searchKeyTargets.get(term);
  if (!target) return false;
  const action = resolveTerminalKeyForSearch(event, isAppleKeyboardPlatform(), target.isOpen());
  if (!action) return false;
  event.preventDefault();
  noteTerminalSearchKeyAction(action);
  target.run(action);
  return true;
}

/**
 * Command blocks (specs/terminal-workbench.md): the tracker and its decorations live with the xterm
 * instance, like the search addon, because side-pane terminals outlive their component.
 */
const blockTrackers = new WeakMap<XTerm, { tracker: TerminalBlockTracker; dispose: () => void }>();

function ensureBlockTracker(term: XTerm): TerminalBlockTracker {
  let existing = blockTrackers.get(term);
  if (!existing) {
    const tracker = new TerminalBlockTracker(term);
    const decorations = decorateTerminalBlocks(term, tracker);
    existing = {
      tracker,
      dispose: () => {
        decorations.dispose();
        tracker.dispose();
      },
    };
    blockTrackers.set(term, existing);
  }
  return existing.tracker;
}

function disposeBlockTracker(term: XTerm): void {
  blockTrackers.get(term)?.dispose();
  blockTrackers.delete(term);
}

/** The user-input gate of each xterm instance (broadcast input, specs/terminal-workbench.md). */
const inputGates = new WeakMap<XTerm, UserInputGate>();

/** An explicit paste by the user (⌘V, context menu): its data counts as the user's input. */
function pasteAsUser(term: XTerm, text: string): void {
  if (
    pasteNeedsConfirmation(text, term.modes.bracketedPasteMode) &&
    !window.confirm("This text contains line breaks, so the shell may run it as commands. Paste it anyway?")
  ) {
    return;
  }
  const gate = inputGates.get(term);
  if (gate) gate.runAsUser(() => term.paste(text));
  else term.paste(text);
}

/** ⌘↑/⌘↓, ⌥⌘↑/⌥⌘↓, ⌘I, ⌘E and Escape inside the terminal; true when consumed. */
function handleTerminalWorkbenchKey(term: XTerm, event: KeyboardEvent): boolean {
  const tracker = blockTrackers.get(term)?.tracker;
  const entry = terminalInstanceRegistry.getByTerm(term);
  if (!tracker || !entry) return false;
  const action = resolveTerminalWorkbenchKey(event, {
    isApple: isAppleKeyboardPlatform(),
    hasBlocks: tracker.blocks().length > 0,
    hasSelection: tracker.selectedBlockId !== null,
  });
  if (!action) return false;
  event.preventDefault();
  if (action.kind === "jump") tracker.jump(action.direction, { bookmarkedOnly: action.bookmarkedOnly });
  else if (action.kind === "clearSelection") tracker.select(null);
  else entry.request({ kind: action.kind });
  return true;
}

/** The instance entry of a terminal whose PTY is ready (specs/terminal-workbench.md). */
function registerTerminalInstance(params: {
  sessionId: string;
  created: TerminalCreateResult;
  term: XTerm;
  tracker: TerminalBlockTracker;
  services: IServiceAccessor;
  workspaceKey: string;
  cwd: string;
  label: string;
  surface: TerminalInstanceEntry["surface"];
}): { entry: TerminalInstanceEntry; unregister: () => void } {
  params.tracker.setNonce(params.created.shellIntegration?.nonce ?? null);
  const entry = createTerminalInstanceEntry({
    sessionId: params.sessionId,
    terminalId: params.created.id,
    term: params.term,
    services: params.services,
    workspaceKey: params.workspaceKey,
    cwd: params.cwd,
    label: params.label,
    shell: params.created.shell ?? null,
    shellIntegration: params.created.shellIntegration ?? null,
    tracker: params.tracker,
    surface: params.surface,
  });
  return { entry, unregister: terminalInstanceRegistry.register(entry) };
}

/** Terminal output with the dim attribute removed while the interface is in increased-contrast mode. */
function dimForAppearance(data: string): string {
  return isHighContrastRoot(document.documentElement) ? stripDimAttribute(data) : data;
}

/** Writes terminal text through the budget, so restored scrollback and notices count too. */
function writeTerminalOutput(term: XTerm, budget: ScrollbackBudget, text: string): void {
  term.write(text);
  budget.note(text);
}

/** Writes the start of a reattached background terminal (specs/persistent-terminals.md). */
function writeTerminalCreateNotices(
  term: XTerm,
  result: TerminalCreateResult,
  exitedWhileClosed: string,
  budget: ScrollbackBudget,
): void {
  if (result.restored?.scrollback) writeTerminalOutput(term, budget, result.restored.scrollback);
  if (result.restored?.exited) writeTerminalOutput(term, budget, `\r\n${exitedWhileClosed}\r\n`);
  if (result.backgroundNotice) writeTerminalOutput(term, budget, `${result.backgroundNotice}\r\n`);
  if (result.shellNotice) writeTerminalOutput(term, budget, `${result.shellNotice}\r\n`);
  // Row 2696: the other window owns the PTY; this tab shows the same content and takes no input.
  if (result.readOnly) writeTerminalOutput(term, budget, "Read-only: another window owns this terminal.\r\n");
}

export function TerminalSession({
  sessionId,
  services,
  cwd,
  isVisible,
  isPanelResizing = false,
  onShellLabelChange,
  onExit,
  onOpenBrowserUrl,
  persistentKey,
  workspaceKey,
  reattach = false,
  onRestored,
  onTitleChange,
  handoffId,
  initialInput,
  onInitialInputConsumed,
  shellProfileId,
  label,
  onInput,
  initialScrollback,
  predictiveEchoEnabled = true,
}: {
  sessionId: string;
  services: IServiceAccessor;
  cwd?: string;
  isVisible: boolean;
  isPanelResizing?: boolean;
  onShellLabelChange: (sessionId: string, shellLabel: string | null) => void;
  onExit?: (sessionId: string, exitCode: number) => void;
  onOpenBrowserUrl: (url: string) => void;
  /**
   * Reuse the cross-component lifecycle session key (only for side-pane terminals).
   * After entering, xterm instances + PTY ownership are transferred to the module-level instance of `sidePaneTerminalSessionRegistry`,
   * The component only detaches the DOM, no dispose; when the key is restored, scrollback history survives across workspaces.
   * For routes that do not use a bottom terminal, the registry level is unchanged.
   */
  persistentKey?: string;
  /**
   * Workspace identity isolation key (= workspaceIdentity?.trim() || workspacePath).
   * Only the persistentKey route writes registry entry.workspaceKey;
   * when the workspace tab actually closes, workspaceKey bulk-recycles PTY (compare with bottom openWorkspaceKeys and recycle).
   * Otherwise it falls back to cwd. The bottom side terminal does not pass persistentKey, so this value does not take effect.
   */
  workspaceKey?: string;
  /** Reattach a background terminal of this workspace when one is waiting (specs/persistent-terminals.md). */
  reattach?: boolean;
  /** Called once when this tab picked up a background terminal. */
  onRestored?: (sessionId: string) => void;
  /** Row 2696: the host's custom tab name for this terminal, when one is set. */
  onTitleChange?: (sessionId: string, title: string) => void;
  /** Starts the program of this terminal handoff instead of a shell (specs/terminal-handoff.md). */
  handoffId?: string;
  /**
   * A command line written to the new shell's prompt after it starts, never executed by Orvlet
   * (row 3197's welcome wizard). The user still presses Enter.
   */
  initialInput?: string;
  /**
   * Called after the PTY accepted the one-time prefilled command. The tab clears its
   * `initialInput`, so a later shell in the same tab never retypes the command.
   */
  onInitialInputConsumed?: (sessionId: string) => void;
  /** A named shell profile of the app settings (row 2486). */
  shellProfileId?: string;
  /** Tab title for the overview and the grid (specs/terminal-workbench.md). */
  label?: string;
  /** Every keystroke and paste of this terminal, for broadcast input in the split grid. */
  onInput?: (sessionId: string, data: string) => void;
  /** Row 2493: scrollback of a reopened archive, written above the new shell. */
  initialScrollback?: string;
  /** Row 2390: echo typing locally in ssh/mosh terminals unless the setting is off. */
  predictiveEchoEnabled?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null);
  const [searchCommand, setSearchCommand] = useState<TerminalSearchCommand | null>(null);
  const searchSeqRef = useRef(0);
  const searchOpenRef = useRef(false);
  searchOpenRef.current = searchCommand !== null;
  const exitedWhileClosedRef = useRef("");
  exitedWhileClosedRef.current = intl.formatMessage({ id: "terminal.restored.exited" });
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  // Row 3198: whether the viewport is above the newest output, for the Jump to latest control.
  const [scrolledUp, setScrolledUp] = useState(false);
  // Row #3453: pending remote SSH OSC 52 clipboard write awaiting explicit per-host consent.
  const [pendingOsc52Request, setPendingOsc52Request] = useState<PendingOsc52ClipboardRequest | null>(null);
  const onOsc52PromptRef = useRef<(request: PendingOsc52ClipboardRequest) => void>(setPendingOsc52Request);
  onOsc52PromptRef.current = setPendingOsc52Request;
  // Row #3401: validated OSC 7577 program-resume coordinates offered by this terminal.
  const [pendingOsc7577Resume, setPendingOsc7577Resume] = useState<Osc7577ResumeHandoffTarget | null>(null);
  const onOsc7577ResumeRef = useRef<(payload: Osc7577ResumePayload) => void>(() => undefined);
  onOsc7577ResumeRef.current = (payload: Osc7577ResumePayload) => {
    setPendingOsc7577Resume(
      buildOsc7577ResumeHandoffTarget(payload, {
        workspaceKey: workspaceKeyRef.current,
        cwd,
      }),
    );
  };
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  // The quick open finder pre-fills its query from this terminal's selection (row 2688); xterm's selection is not in the DOM.
  useEffect(() => registerQuickOpenSelectionReader(() => termRef.current?.getSelection() ?? ""), []);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const terminalIdRef = useRef<string | undefined>(undefined);
  const isVisibleRef = useRef(isVisible);
  const resizeRAFRef = useRef(0);
  const resizeThrottleTimerRef = useRef<number | null>(null);
  const isPanelResizingRef = useRef(isPanelResizing);
  const resizeRequestStatsRef = useRef({ fit: 0, queued: 0, sent: 0, skipped: 0 });
  const lastSentTerminalSizeRef = useRef<TerminalSize | null>(null);
  const pendingTerminalSizeRef = useRef<TerminalSize | null>(null);
  const resizeInFlightRef = useRef(false);
  const focusRAFRef = useRef(0);
  const exitedMessageRef = useRef("");
  const exitHandlerRef = useRef(onExit);
  const onRestoredRef = useRef(onRestored);
  onRestoredRef.current = onRestored;
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const openBrowserUrlRef = useRef(onOpenBrowserUrl);
  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;
  const labelRef = useRef(label ?? "Terminal");
  labelRef.current = label ?? "Terminal";
  const [contextBlockId, setContextBlockId] = useState<string | null>(null);
  const [selectionAtMenu, setSelectionAtMenu] = useState(false);
  const terminalProfileThemeRef = useRef<ITheme | undefined>(undefined);
  const terminalThemeExplicitRef = useRef(false);
  const predictiveEchoRef = useRef<PredictiveEcho | null>(null);
  const predictiveEchoEnabledRef = useRef(predictiveEchoEnabled !== false);
  predictiveEchoEnabledRef.current = predictiveEchoEnabled !== false;
  const remoteForegroundRef = useRef(false);

  exitedMessageRef.current = intl.formatMessage({ id: "terminal.exited" });
  exitHandlerRef.current = onExit;
  // Row 2390: only a remote shell gets predictions. Polling the foreground program is cheap and
  // catches ssh started after this terminal was created; the block tracker is checked per key too.
  useEffect(() => {
    const timer = setInterval(() => {
      const id = terminalIdRef.current;
      if (!id || !predictiveEchoEnabledRef.current) return;
      void services.terminalService
        .getForegroundProcess({ id })
        .then(({ name }) => {
          remoteForegroundRef.current = isRemoteTerminalProgram(name);
        })
        .catch(() => undefined);
    }, 1_500);
    return () => clearInterval(timer);
  }, [services.terminalService]);
  openBrowserUrlRef.current = onOpenBrowserUrl;

  const flushTerminalServiceResize = useCallback(() => {
    if (resizeInFlightRef.current) {
      return;
    }

    const terminalId = terminalIdRef.current;
    const pendingSize = pendingTerminalSizeRef.current;
    if (!terminalId || !pendingSize) {
      return;
    }

    pendingTerminalSizeRef.current = null;
    resizeInFlightRef.current = true;
    resizeRequestStatsRef.current.sent += 1;

    const startedAt = performance.now();
    void services.terminalService
      .resize({
        id: terminalId,
        cols: pendingSize.cols,
        rows: pendingSize.rows,
      })
      .then(() => {
        logger.debug("[Terminal] resize sent", {
          cols: pendingSize.cols,
          durationMs: Math.round(performance.now() - startedAt),
          fitCount: resizeRequestStatsRef.current.fit,
          queuedCount: resizeRequestStatsRef.current.queued,
          rows: pendingSize.rows,
          sentCount: resizeRequestStatsRef.current.sent,
          skippedCount: resizeRequestStatsRef.current.skipped,
          terminalId,
          terminalTabId: sessionId,
        });
      })
      .catch((error) => {
        logger.warn("[Terminal] resize failed:", error);
      })
      .finally(() => {
        resizeInFlightRef.current = false;
        if (pendingTerminalSizeRef.current) {
          flushTerminalServiceResize();
        }
      });
  }, [services.terminalService, sessionId]);

  const queueTerminalServiceResize = useCallback(
    (size: TerminalSize) => {
      const lastSentSize = lastSentTerminalSizeRef.current;
      const pendingSize = pendingTerminalSizeRef.current;
      if (
        (lastSentSize?.cols === size.cols && lastSentSize.rows === size.rows && !pendingSize) ||
        (pendingSize?.cols === size.cols && pendingSize.rows === size.rows)
      ) {
        resizeRequestStatsRef.current.skipped += 1;
        return;
      }

      pendingTerminalSizeRef.current = size;
      lastSentTerminalSizeRef.current = size;
      resizeRequestStatsRef.current.queued += 1;
      flushTerminalServiceResize();
    },
    [flushTerminalServiceResize],
  );

  const clearResizeThrottleTimer = useCallback(() => {
    if (resizeThrottleTimerRef.current) {
      window.clearTimeout(resizeThrottleTimerRef.current);
      resizeThrottleTimerRef.current = null;
    }
  }, []);

  const requestFitAndResize = useCallback(
    (reason: TerminalResizeReason = "observer") => {
      if (resizeRAFRef.current) {
        cancelAnimationFrame(resizeRAFRef.current);
      }

      resizeRAFRef.current = requestAnimationFrame(() => {
        resizeRAFRef.current = 0;
        const el = containerRef.current;
        const term = termRef.current;
        const fitAddon = fitAddonRef.current;
        if (
          !isVisibleRef.current ||
          !el ||
          !term ||
          !fitAddon ||
          el.clientWidth <= 0 ||
          el.clientHeight <= 0
        ) {
          return;
        }

        try {
          resizeRequestStatsRef.current.fit += 1;
          fitAddon.fit();
        } catch (error) {
          logger.warn("[Terminal] fit failed:", error);
          return;
        }

        logger.debug("[Terminal] fit requested resize", {
          cols: term.cols,
          reason,
          resizing: isPanelResizingRef.current,
          rows: term.rows,
          terminalId: terminalIdRef.current,
          terminalTabId: sessionId,
        });
        queueTerminalServiceResize({ cols: term.cols, rows: term.rows });
      });
    },
    [queueTerminalServiceResize, sessionId],
  );

  const scheduleFitAndResize = useCallback(
    (reason: TerminalResizeReason = "observer") => {
      if (!isPanelResizingRef.current || reason === "final") {
        clearResizeThrottleTimer();
        requestFitAndResize(reason);
        return;
      }

      if (resizeThrottleTimerRef.current) {
        return;
      }

      // When the terminal is tall, ResizeObserver is triggered continuously according to the layout.
      // xterm fit + PTY resize is a combination of synchronous layout and cross-process requests; track only at a constant low-frequency preview, and flush the final size again after debounce.
      resizeThrottleTimerRef.current = window.setTimeout(() => {
        resizeThrottleTimerRef.current = null;
        requestFitAndResize("drag");
      }, TERMINAL_RESIZE_DRAG_THROTTLE_MS);
    },
    [clearResizeThrottleTimer, requestFitAndResize],
  );

  const requestFocus = useCallback(() => {
    if (focusRAFRef.current) {
      cancelAnimationFrame(focusRAFRef.current);
    }

    focusRAFRef.current = requestAnimationFrame(() => {
      focusRAFRef.current = 0;
      const term = termRef.current;
      if (!isVisibleRef.current || !term) {
        return;
      }

      // When opening/creating/switching a terminal, React only updates the tab; focus remains on the button or input box.
      // xterm's textarea is created after opening; wait for the next frame to confirm the current session before it can be focused again.
      term.focus();
      logger.debug("[Terminal] focused visible terminal", {
        terminalId: terminalIdRef.current,
        terminalTabId: sessionId,
      });
    });
  }, [sessionId]);

  useEffect(() => {
    isVisibleRef.current = isVisible;
    if (isVisible) {
      scheduleFitAndResize("visible");
      requestFocus();
    }
  }, [isVisible, requestFocus, scheduleFitAndResize]);

  useEffect(() => {
    const wasResizing = isPanelResizingRef.current;
    isPanelResizingRef.current = isPanelResizing;
    if (wasResizing && !isPanelResizing && isVisibleRef.current) {
      scheduleFitAndResize("final");
    }
  }, [isPanelResizing, scheduleFitAndResize]);

  const applyTerminalFont = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const profile = terminalFontProfiles.get(term);
    const selected = () => appearanceTerminalFontFamily(document.documentElement, profile) ?? DEFAULT_TERMINAL_FONT_FAMILY;
    const family = selected();
    if (term.options.fontFamily === family) return;
    void waitForTerminalFonts(document.fonts, term.options.fontSize ?? 13, family).then(() => {
      if (termRef.current !== term || terminalFontProfiles.get(term) !== profile || selected() !== family) return;
      term.options.fontFamily = family;
      scheduleFitAndResize("observer");
    });
  }, [scheduleFitAndResize]);

  useEffect(() => {
    window.addEventListener("orvlet:appearance-applied", applyTerminalFont);
    window.addEventListener(LOCAL_FONTS_CHANGED, applyTerminalFont);
    return () => {
      window.removeEventListener("orvlet:appearance-applied", applyTerminalFont);
      window.removeEventListener(LOCAL_FONTS_CHANGED, applyTerminalFont);
    };
  }, [applyTerminalFont]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // ===== persistentKey path: side-pane terminal session kept across workspaces =====
    // xterm instances + PTY ownership are transferred to the module-level instance of sidePaneTerminalSessionRegistry,
    // The component only detaches the DOM, no dispose; when persistentKey is restored, scrollback is preserved across workspaces.
    // Routes that do not use a bottom-side terminal and do not pass persistentKey leave the registry level unchanged.
    if (persistentKey) {
      terminalProfileThemeRef.current = undefined;
      const existingEntry = sidePaneTerminalSessionRegistry.get(persistentKey);

      // --- Recovery routes: switch back to workspace / restore, entry is already in registry ---
      if (existingEntry) {
        termRef.current = existingEntry.term;
        fitAddonRef.current = existingEntry.fitAddon;
        applyTerminalFont();
        setSearchAddon(ensureTerminalSearchAddon(existingEntry.term));
        terminalIdRef.current = existingEntry.terminalId || undefined;
        el.appendChild(existingEntry.hostEl);
        existingEntry.term.options.theme = mergeTerminalTheme(existingEntry.profileTheme, { allowChrome: existingEntry.profileThemeExplicit === true });
        existingEntry.term.options.minimumContrastRatio = terminalContrastFloor(isHighContrastRoot(document.documentElement));
        const reuseScrollBinding = bindTerminalScrollbackMount(existingEntry.term, existingEntry.scrollbackBudget, el, setScrolledUp);
        const reuseThemeObserver = new MutationObserver(() => {
          // Read from entry.profileTheme: repair the local component ref reinitialized to undefined,
          // profileTheme exists only in the registry entry, so it must be read from entry (otherwise the terminal color configured by the user is lost).
          existingEntry.term.options.theme = mergeTerminalTheme(existingEntry.profileTheme, { allowChrome: existingEntry.profileThemeExplicit === true });
          existingEntry.term.options.minimumContrastRatio = terminalContrastFloor(isHighContrastRoot(document.documentElement));
        });
        reuseThemeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["class", "data-contrast", "style"],
        });
        let reuseResizeRAF = 0;
        const reuseResizeObserver = new ResizeObserver(() => {
          if (!isVisibleRef.current) return;
          if (reuseResizeRAF) cancelAnimationFrame(reuseResizeRAF);
          reuseResizeRAF = requestAnimationFrame(() => scheduleFitAndResize("observer"));
        });
        reuseResizeObserver.observe(el);
        try {
          resizeRequestStatsRef.current.fit += 1;
          existingEntry.fitAddon.fit();
        } catch (error) {
          logger.warn("[Terminal] persistent reuse fit failed:", error);
        }
        if (isVisibleRef.current) {
          requestFocus();
        }
        logger.debug("[Terminal] persistent reuse", {
          terminalTabId: sessionId,
          persistentKey,
        });
        return () => {
          reuseScrollBinding.dispose();
          reuseThemeObserver.disconnect();
          reuseResizeObserver.disconnect();
          if (reuseResizeRAF) cancelAnimationFrame(reuseResizeRAF);
          sidePaneTerminalSessionRegistry.detachDom(persistentKey);
          // No dispose: term/PTY/all subscriptions remain in the registry for the next reuse.
          termRef.current = null;
          fitAddonRef.current = null;
        };
      }

      // --- First Created: Permanent hostEl, term open to hostEl, Resources in registry ---
      const hostEl = document.createElement("div");
      hostEl.className = "terminal-xterm-shell h-full min-h-0 w-full overflow-hidden";
      el.appendChild(hostEl);

      let ptyCancelled = false;
      const registryDisposers: IDisposable[] = [];
      const localDisposers: IDisposable[] = [];

      const term = new XTerm({
        fontSize: 13,
        fontFamily: appearanceTerminalFontFamily() ?? DEFAULT_TERMINAL_FONT_FAMILY,
        // Search highlights use decorations, a proposed xterm API (specs/terminal-search.md).
        allowProposedApi: true,
        // Unfocused terminals show a hollow cursor so focus ownership stays unambiguous.
        cursorInactiveStyle: "outline",
        scrollback: TERMINAL_SCROLLBACK_MAX_LINES,
        minimumContrastRatio: terminalContrastFloor(isHighContrastRoot(document.documentElement)),
        theme: mergeTerminalTheme(terminalProfileThemeRef.current, { allowChrome: terminalThemeExplicitRef.current }),
        linkHandler: {
          allowNonHttpProtocols: false,
          activate(event, text) {
            if (!isHttpTerminalUrl(text)) return;
            event.preventDefault();
            logger.debug("[Terminal] open OSC 8 http link", { url: text });
            openBrowserUrlRef.current(text);
          },
        } satisfies ILinkHandler,
      });
      termRef.current = term;
      const scrollbackBudget = new ScrollbackBudget(term);
      registryDisposers.push({ dispose: () => scrollbackBudget.dispose() });
      localDisposers.push(bindTerminalScrollbackMount(term, scrollbackBudget, el, setScrolledUp));
      const notificationHandlers = registerTerminalAgentNotificationHandlers(term.parser, sessionId);
      registryDisposers.push(notificationHandlers);
      registryDisposers.push(registerTerminalOutputReader(sessionId, term));
      registryDisposers.push(registerTerminalProgramStatusHandler(term.parser, (data) => term.input(data, false)));
      registryDisposers.push(
        registerTerminalOsc7577Handler(
          term.parser,
          (payload) => onOsc7577ResumeRef.current(payload),
          () => logger.warn("[Terminal] dropped malformed OSC 7577 sequence in xterm parser", { sessionId }),
        ),
      );

      const fitAddon = new FitAddon();
      fitAddonRef.current = fitAddon;
      term.loadAddon(fitAddon);
      const tracker = ensureBlockTracker(term);
      term.loadAddon(
        new ClipboardAddon(
          undefined,
          createOsc52ClipboardProvider({
            getTarget: () =>
              resolveTerminalOsc52Target({
                workspaceIdentity: workspaceKeyRef.current,
                remoteForeground: remoteForegroundRef.current,
                runningCommands: tracker
                  .blocks()
                  .filter((block) => block.status === "running")
                  .map((block) => block.command),
              }),
            evaluateConsent: services.terminalService.evaluateOsc52ClipboardConsent
              ? (request) => services.terminalService.evaluateOsc52ClipboardConsent!(request)
              : undefined,
            writeSystemClipboard: (text) => navigator.clipboard.writeText(text),
            readSystemClipboard: () => navigator.clipboard.readText(),
            onPromptRequired: (request) => onOsc52PromptRef.current(request),
            onBlocked: ({ hostId, reason, operation }) => {
              logger.warn("[Terminal] OSC 52 clipboard operation blocked", { hostId, reason, operation });
            },
          }),
        ),
      );
      setSearchAddon(ensureTerminalSearchAddon(term));
      predictiveEchoRef.current = createPredictiveEcho({
        write: (text) => {
          term.write(text);
          scrollbackBudget.note(text);
        },
        cursorX: () => term.buffer.active.cursorX,
        isActive: () =>
          predictiveEchoEnabledRef.current &&
          !isTerminalPasswordPromptActive(sessionId) &&
          (remoteForegroundRef.current ||
            tracker.blocks().some((block) => block.status === "running" && isRemoteTerminalCommand(block.command))),
      });
      term.open(hostEl);
      if (initialScrollback) writeTerminalOutput(term, scrollbackBudget, initialScrollback);
      // Web fonts may load after the first measure: re-fit once they are ready (bounded wait).
      const fontsReady = waitForTerminalFonts(document.fonts, 13, term.options.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY);
      // Broadcast input takes only the user's keyboard and paste input (specs/terminal-workbench.md).
      const inputGate = createUserInputGate(hostEl);
      inputGates.set(term, inputGate);
      registryDisposers.push({ dispose: () => inputGate.dispose() } as IDisposable);

      let initialTerminalSize: TerminalSize | null = null;
      if (isVisibleRef.current && hostEl.clientWidth > 0 && hostEl.clientHeight > 0) {
        try {
          resizeRequestStatsRef.current.fit += 1;
          fitAddon.fit();
          initialTerminalSize = { cols: term.cols, rows: term.rows };
          lastSentTerminalSizeRef.current = initialTerminalSize;
          logger.debug("[Terminal] initial fit before create (persistent)", {
            cols: initialTerminalSize.cols,
            rows: initialTerminalSize.rows,
            terminalTabId: sessionId,
          });
        } catch (error) {
          logger.warn("[Terminal] persistent initial fit failed:", error);
        }
      }
      if (isVisibleRef.current) {
        requestFocus();
      }

      // Part of the component: customKeyEventHandler (Depending on components inputFallback ref)
      term.attachCustomKeyEventHandler((e) => {
        const imeBytes = imeControlBytes(e);
        if (imeBytes !== null) {
          term.input(imeBytes, true);
          return false;
        }
        if (handleTerminalSearchKey(term, e)) return false;
        if (handleTerminalWorkbenchKey(term, e)) return false;
        // Row 3198: Shift+PageUp/PageDown scroll, Ctrl/Cmd+Shift+Home/End jump (both terminal modes).
        if (handleTerminalScrollbackNavigationKey(term, e, isAppleKeyboardPlatform())) return false;
        if (e.type !== "keydown") return true;
        if (!(e.metaKey || e.ctrlKey)) return true;
        const key = e.key.toLowerCase();
        if (key === "c" && term.hasSelection()) {
          void navigator.clipboard.writeText(term.getSelection()).catch((err) => {
            logger.warn("[Terminal] copy via shortcut failed:", err);
          });
          return false;
        }
        if (key === "v") {
          // attachCustomKeyEventHandler return false Just stop xterm Processed Ctrl+V,
          // The browser will not cancel the original post paste The event is handmade paste Once after,
          // originally paste will be again xterm The built-in monitoring is written once, leading to the fast key attachment repeated.
          // Therefore, it is necessary to first cancel the default event, and then keep the manual reading of the cutting board one-time writing.
          // The road (the bottom side) terminal)Byte match: Two copies have moved here ( persistentKey missed debug The Diary,
          // The restructuring continues to be one wireTerminalProcessing The note is later deleted.
          e.preventDefault();
          e.stopPropagation();
          navigator.clipboard
            .readText()
            .then((text) => {
              logger.debug("[Terminal] paste via shortcut", { length: text.length });
              if (text) pasteAsUser(term, text);
            })
            .catch((err) => logger.warn("[Terminal] paste via shortcut failed:", err));
          return false;
        }
        return true;
      });

      // Local components: Topic observer
      const themeObserver = new MutationObserver(() => {
        // from entry.profileTheme to read: profile theme Property is registry entry, the permanent position;
        // Local components terminalProfileThemeRef It will be lost after hanging profile theme, cannot be done observer The data source.
        term.options.theme = mergeTerminalTheme(entry.profileTheme, { allowChrome: entry.profileThemeExplicit === true });
        term.options.minimumContrastRatio = terminalContrastFloor(isHighContrastRoot(document.documentElement));
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["class", "data-contrast", "style"],
      });
      localDisposers.push({ dispose: () => themeObserver.disconnect() } as IDisposable);

      // entered registry: linkProvider (detached Keep it harmless)
      registryDisposers.push(
        term.registerLinkProvider({
          provideLinks(bufferLineNumber, callback) {
            const links = getHttpLinksForTerminalBufferLine(
              term.buffer.active,
              bufferLineNumber,
              term.cols,
            )?.map(
              (link): ILink => ({
                ...link,
                activate(event, text) {
                  event.preventDefault();
                  logger.debug("[Terminal] open plain http link", { url: text });
                  openBrowserUrlRef.current(text);
                },
              }),
            );
            callback(links);
          },
        }),
      );

      // entry First place to deposit registry (terminalId Sweated, hanged/Recovery according to this judgment
      const entry: SidePaneTerminalSessionEntry = {
        key: persistentKey,
        term,
        fitAddon,
        scrollbackBudget,
        terminalId: "",
        cwd: cwd ?? "",
        // workspaceKey used workspace tab Really closed workspace Mass recycling (parallel to the bottom) openWorkspaceKeys).
        workspaceKey: workspaceKey ?? cwd ?? "",
        hostEl,
        dispose: () => {}, // immediately completed
        foregroundProcess: async () =>
          entry.terminalId ? await services.terminalService.getForegroundProcess({ id: entry.terminalId }) : { busy: false, name: null },
      };
      entry.dispose = () => {
        ptyCancelled = true;
        for (const d of registryDisposers) {
          try {
            d.dispose();
          } catch (error) {
            logger.warn("[Terminal] persistent dispose disposer failed:", error);
          }
        }
        if (entry.terminalId) {
          void services.terminalService.dispose({ id: entry.terminalId });
        }
        disposeBlockTracker(term);
        try {
          term.dispose();
        } catch (error) {
          logger.warn("[Terminal] persistent term.dispose failed:", error);
        }
      };
      sidePaneTerminalSessionRegistry.register(persistentKey, entry);

      // create PTY (The Exit)
      // The PTY size is taken after the bounded font wait and a re-fit, so wide-glyph cells give the right grid.
      void fontsReady
        .then(() => {
          if (ptyCancelled) return null;
          try {
            if (isVisibleRef.current && hostEl.clientWidth > 0 && hostEl.clientHeight > 0) {
              resizeRequestStatsRef.current.fit += 1;
              fitAddon.fit();
              lastSentTerminalSizeRef.current = { cols: term.cols, rows: term.rows };
            }
          } catch (error) {
            logger.warn("[Terminal] refit after fonts failed:", error);
          }
          return services.terminalService.create({
            cols: term.cols,
            rows: term.rows,
            cwd,
            workspaceKey,
            ...(handoffId ? { handoffId } : {}),
            ...(shellProfileId ? { shellProfileId } : {}),
          });
        })
        .then((created) => {
          if (!created) return;
          const { id, shell, fontFamily, fontSize, theme, themeExplicit, fontFamilySource } = created;
          if (ptyCancelled) {
            // cleanup It has happened: Kill this orphan PTY, Not to enter entry
            void services.terminalService.dispose({ id });
            return;
          }
          entry.terminalId = id;
          terminalIdRef.current = id;
          const instance = registerTerminalInstance({
            sessionId,
            created,
            term,
            tracker,
            services,
            workspaceKey: workspaceKey ?? cwd ?? "",
            cwd: cwd ?? "",
            label: labelRef.current,
            surface: "side-pane",
          });
          registryDisposers.push({ dispose: instance.unregister } as IDisposable);
          if (created.restored?.exited) notificationHandlers.dispose();
          if (created.title) onTitleChangeRef.current?.(sessionId, created.title);
          writeTerminalCreateNotices(term, created, exitedWhileClosedRef.current, scrollbackBudget);
          // Compared to the original route: id ready immediately after flush Created during the period resize (pendingTerminalSizeRef).
          // otherwise scheduleFitAndResize("init") will be because pendingSize to jump over, PTY Stop the mistake cols/rows.
          flushTerminalServiceResize();
          terminalFontProfiles.set(term, { family: fontFamily || DEFAULT_TERMINAL_FONT_FAMILY, custom: fontFamilySource === "custom" });
          const nextFontSize = normalizeTerminalFontSize(fontSize);
          if (nextFontSize) {
            term.options.fontSize = nextFontSize;
          }
          applyTerminalFont();
          terminalProfileThemeRef.current = theme as ITheme | undefined;
          terminalThemeExplicitRef.current = themeExplicit === true;
          // profile theme Transfer of ownership registry entry,
          // Intercomponent life cycle recycling is not lost (originally written only local components) ref, New components after hanging ref=undefined → Recycled observer using undefined The fusion → and lost).
          entry.profileTheme = theme as ITheme | undefined;
          entry.profileThemeExplicit = themeExplicit === true;
          term.options.theme = mergeTerminalTheme(entry.profileTheme, { allowChrome: entry.profileThemeExplicit === true });
          const nextShellLabel = formatShellLabel(shell);
          logger.info("[Terminal] shell resolved (persistent):", {
            cwd,
            fontFamilySource,
            shell,
            shellLabel: nextShellLabel,
            terminalId: id,
            terminalTabId: sessionId,
          });
          onShellLabelChange(sessionId, nextShellLabel);
          scheduleFitAndResize("init");
          if (isVisibleRef.current) {
            requestFocus();
          }

          // data Subscribe to → term.write (entered registry, detached The time is accumulated scrollback)
          // Kitty graphics (specs/terminal-kitty-graphics.md): images are cut out of the stream and drawn over the screen.
          const kitty = new KittyGraphicsOverlay(term, {
            reply: (text) => sendTerminalInput((request) => services.terminalService.write(request), id, text),
            readFile: (request) => services.terminalService.readGraphicsFile(request),
          });
          // MAC-25: Coalesce bursty PTY output (> 64 B) at 120 Hz ProMotion requestAnimationFrame
          // while keeping small interactive keystroke echoes synchronous (0 ms lag).
          const mapTerminalText = (text: string) =>
            dimForAppearance(normalizePowerShellReadlineRedraw(text, shell));
          const ptyWriteBatcher =
            typeof globalThis.requestAnimationFrame === "function"
              ? createRafStreamBatcher<string>({
                  merge: (pending, incoming) => pending + incoming,
                  onFlush: (batched) => kitty.write(batched, mapTerminalText),
                })
              : null;
          registryDisposers.push({
            dispose: () => {
              ptyWriteBatcher?.flushNow();
              kitty.dispose();
            },
          });
          registryDisposers.push(
            services.terminalService.onDynamicData(id)((data) => {
              feedTerminalPasswordOutput(sessionId, data);
              const shown = predictiveEchoRef.current?.output(data) ?? data;
              if (shown) {
                if (ptyWriteBatcher && shown.length > 64) {
                  ptyWriteBatcher.push(shown);
                } else {
                  ptyWriteBatcher?.flushNow();
                  kitty.write(shown, mapTerminalText);
                }
              }
              scrollbackBudget.note(data);
              for (const tap of instance.entry.dataTaps) tap(data);
            }),
          );
          if (services.terminalService.onDynamicOsc7577Resume) {
            registryDisposers.push(
              services.terminalService.onDynamicOsc7577Resume(id)((payload) => {
                onOsc7577ResumeRef.current(payload);
              }),
            );
          }
          if (services.terminalService.getLatestOsc7577Resume) {
            void services.terminalService
              .getLatestOsc7577Resume({ id })
              .then((payload) => {
                if (!ptyCancelled && payload) onOsc7577ResumeRef.current(payload);
              })
              .catch(() => undefined);
          }
          // Row 3197: write the welcome-wizard command only after the output subscription is
          // live, so the shell's echo appears at the prompt. Nothing is executed here.
          if (initialInput) {
            void writeTerminalInitialInput(
              (request) => services.terminalService.write(request),
              id,
              initialInput,
            ).then((written) => {
              if (written) onInitialInputConsumed?.(sessionId);
            });
          }
          // exit Subscribe to (in) registry, The original route: there is onExit If not, then write out the message.)
          registryDisposers.push(
            services.terminalService.onDynamicExit(id)((exitCode) => {
              ptyWriteBatcher?.flushNow();
              notificationHandlers.dispose();
              const exitHandler = exitHandlerRef.current;
              logger.info("[Terminal] persistent session exited", {
                autoClose: Boolean(exitHandler),
                exitCode,
                terminalId: id,
                terminalTabId: sessionId,
              });
              if (exitHandler) {
                exitHandler(sessionId, exitCode);
                return;
              }
              // side pane Terminal not communicated onExit, Save the removal advice.
              writeTerminalOutput(term, scrollbackBudget, `\r\n${exitedMessageRef.current}\r\n`);
            }),
          );

          // onData (entered registry, by term Permanent to stay:
          // cannot be released localDisposers: cleanup(detach) It will be cancelled, and the recovery path will not be connected
          // Caused the Cut workspace after scrollback But cannot enter the interaction.
          // Entry subscription life cycle must be = entry The life cycle ( term and the permanent, detach not to cancel.
          registryDisposers.push(
            term.onData((data) => {
              predictiveEchoRef.current?.input(data);
              sendTerminalInput((request) => services.terminalService.write(request), id, data);
              feedTerminalPasswordInput(sessionId, data);
              if (inputGate.isUserInput()) {
                onInputRef.current?.(sessionId, data);
                recordTerminalActivity(workspaceKey, cwd);
              }
            }),
          );
        })
        .catch((error) => {
          if (ptyCancelled) return;
          const message = error instanceof Error ? error.message : String(error);
          logger.error("[Terminal] persistent create failed:", error);
          writeTerminalOutput(term, scrollbackBudget, `\r\n[Terminal failed to start]\r\n${message}\r\n`);
          // PTY Failure must be released registry This time occupied entry.
          // entry On top of the terminalId="" occupy first register (line 541), Again the outskirts terminalService.create().
          // If failure is not released, terminalId="" The Zombie entry will remain registry, to hang/Cut workspace in time
          // Routes to the Highway (see above) existingEntry Direct recovery has started failure xterm, and never again
          // terminalService.create(), The terminal is unconnected permanently PTY.
          //
          // ownership Examination (stable program): Only registry current entry This time it was created entry It was time to release.
          // The extreme period: create reject The component may have been removed before it is triggered ( cleanup already release Half finished, see below !entry.terminalId
          // and hanging up, registry It was created once entry No brain at this time release It will be dissolved entry.
          // Closed package entry Reference to comparison registry Current value: Every creation is new entry Objects, referring to comparative natural differences between generations.
          const currentEntry = sidePaneTerminalSessionRegistry.get(persistentKey);
          if (currentEntry === entry) {
            sidePaneTerminalSessionRegistry.release(persistentKey);
          }
        });

      // Part of the component: resize observer
      let resizeRAF = 0;
      const resizeObserver = new ResizeObserver(() => {
        if (!isVisibleRef.current) return;
        if (resizeRAF) cancelAnimationFrame(resizeRAF);
        resizeRAF = requestAnimationFrame(() => scheduleFitAndResize("observer"));
      });
      resizeObserver.observe(el);

      logger.debug("[Terminal] persistent create", {
        terminalTabId: sessionId,
        persistentKey,
      });

      return () => {
        ptyCancelled = true;
        themeObserver.disconnect();
        resizeObserver.disconnect();
        if (resizeRAF) cancelAnimationFrame(resizeRAF);
        for (const d of localDisposers) {
          try {
            d.dispose();
          } catch (error) {
            logger.warn("[Terminal] persistent cleanup local disposer failed:", error);
          }
        }
        // PTY Unprepared or removed (very rare): recycled half-final products entry, Avoid reusing to the empty PTY
        if (!entry.terminalId) {
          sidePaneTerminalSessionRegistry.release(persistentKey);
        } else {
          sidePaneTerminalSessionRegistry.detachDom(persistentKey);
        }
        termRef.current = null;
        fitAddonRef.current = null;
      };
    }
    // ===== persistentKey The path ended =====

    let disposed = false;
    terminalProfileThemeRef.current = undefined;

    const term = new XTerm({
      fontSize: 13,
      fontFamily: appearanceTerminalFontFamily() ?? DEFAULT_TERMINAL_FONT_FAMILY,
      allowProposedApi: true,
      cursorInactiveStyle: "outline",
      scrollback: TERMINAL_SCROLLBACK_MAX_LINES,
        minimumContrastRatio: terminalContrastFloor(isHighContrastRoot(document.documentElement)),
      theme: mergeTerminalTheme(terminalProfileThemeRef.current, { allowChrome: terminalThemeExplicitRef.current }),
      linkHandler: {
        allowNonHttpProtocols: false,
        activate(event, text) {
          if (!isHttpTerminalUrl(text)) {
            return;
          }
          event.preventDefault();
          logger.debug("[Terminal] open OSC 8 http link", { url: text });
          openBrowserUrlRef.current(text);
        },
      } satisfies ILinkHandler,
    });
    termRef.current = term;
    const scrollbackBudget = new ScrollbackBudget(term);
    const scrollWatcher = bindTerminalScrollbackMount(term, scrollbackBudget, el, setScrolledUp);
    const notificationHandlers = registerTerminalAgentNotificationHandlers(term.parser, sessionId);
    const disposables: IDisposable[] = [
      { dispose: () => scrollbackBudget.dispose() },
      notificationHandlers,
      scrollWatcher,
      registerTerminalOutputReader(sessionId, term),
      registerTerminalProgramStatusHandler(term.parser, (data) => term.input(data, false)),
      registerTerminalOsc7577Handler(
        term.parser,
        (payload) => onOsc7577ResumeRef.current(payload),
        () => logger.warn("[Terminal] dropped malformed OSC 7577 sequence in xterm parser", { sessionId }),
      ),
    ];

    const fitAddon = new FitAddon();
    fitAddonRef.current = fitAddon;
    term.loadAddon(fitAddon);
    const tracker = ensureBlockTracker(term);
    // Row #3453: OSC 52 clipboard access enforces per-host SSH consent and byte bounds via ITerminalService.
    term.loadAddon(
      new ClipboardAddon(
        undefined,
        createOsc52ClipboardProvider({
          getTarget: () =>
            resolveTerminalOsc52Target({
              workspaceIdentity: workspaceKeyRef.current,
              remoteForeground: remoteForegroundRef.current,
              runningCommands: tracker
                .blocks()
                .filter((block) => block.status === "running")
                .map((block) => block.command),
            }),
          evaluateConsent: services.terminalService.evaluateOsc52ClipboardConsent
            ? (request) => services.terminalService.evaluateOsc52ClipboardConsent!(request)
            : undefined,
          writeSystemClipboard: (text) => navigator.clipboard.writeText(text),
          readSystemClipboard: () => navigator.clipboard.readText(),
          onPromptRequired: (request) => onOsc52PromptRef.current(request),
          onBlocked: ({ hostId, reason, operation }) => {
            logger.warn("[Terminal] OSC 52 clipboard operation blocked", { hostId, reason, operation });
          },
        }),
      ),
    );
    setSearchAddon(ensureTerminalSearchAddon(term));
    predictiveEchoRef.current = createPredictiveEcho({
      write: (text) => {
        term.write(text);
        scrollbackBudget.note(text);
      },
      cursorX: () => term.buffer.active.cursorX,
      isActive: () =>
        predictiveEchoEnabledRef.current &&
        !isTerminalPasswordPromptActive(sessionId) &&
        (remoteForegroundRef.current ||
          tracker.blocks().some((block) => block.status === "running" && isRemoteTerminalCommand(block.command))),
    });
    term.open(el);
    if (initialScrollback) writeTerminalOutput(term, scrollbackBudget, initialScrollback);
    const fontsReady = waitForTerminalFonts(document.fonts, 13, term.options.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY);
    // Broadcast input takes only the user's keyboard and paste input (specs/terminal-workbench.md).
    const inputGate = createUserInputGate(el);
    inputGates.set(term, inputGate);
    let initialTerminalSize: TerminalSize | null = null;
    if (isVisibleRef.current && el.clientWidth > 0 && el.clientHeight > 0) {
      try {
        // side pane When the terminal is charged xterm default number created PTY,
        // Start the loss afterwards fit/resize The error is reorganized by error width zsh It may show anti-white PROMPT_EOL_MARK.
        // Sync first when seen fit, Again the real cols/rows start PTY, Avoid starting output and size adjustment.
        resizeRequestStatsRef.current.fit += 1;
        fitAddon.fit();
        initialTerminalSize = { cols: term.cols, rows: term.rows };
        lastSentTerminalSizeRef.current = initialTerminalSize;
        logger.debug("[Terminal] initial fit before create", {
          cols: initialTerminalSize.cols,
          rows: initialTerminalSize.rows,
          terminalTabId: sessionId,
        });
      } catch (error) {
        logger.warn("[Terminal] initial fit failed:", error);
      }
    }
    if (isVisibleRef.current) {
      requestFocus();
    }

    // to stop Ctrl/Cmd+C, Ctrl/Cmd+V:
    // - Ctrl+C is sent to the PTY as SIGINT, so with a selection it must copy instead;
    // - Ctrl+V Not to be stopped `^V` The characters enter.
    term.attachCustomKeyEventHandler((e) => {
      const imeBytes = imeControlBytes(e);
      if (imeBytes !== null) {
        term.input(imeBytes, true);
        return false;
      }
      if (handleTerminalSearchKey(term, e)) return false;
      if (handleTerminalWorkbenchKey(term, e)) return false;
      // Row 3198: Shift+PageUp/PageDown scroll, Ctrl/Cmd+Shift+Home/End jump (both terminal modes).
      if (handleTerminalScrollbackNavigationKey(term, e, isAppleKeyboardPlatform())) return false;
      if (e.type !== "keydown") return true;
      if (!(e.metaKey || e.ctrlKey)) return true;
      const key = e.key.toLowerCase();
      if (key === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection()).catch((err) => {
          logger.warn("[Terminal] copy via shortcut failed:", err);
        });
        return false;
      }
      if (key === "v") {
        // attachCustomKeyEventHandler return false Just stop xterm Processed Ctrl+V,
        // The browser will not cancel the original post paste The event is handmade paste Once after,
        // originally paste will be again xterm The built-in monitoring is written once, leading to the fast key attachment repeated.
        // Therefore, it is necessary to first cancel the default event, and then keep the manual reading of the cutting board one-time writing.
        e.preventDefault();
        e.stopPropagation();
        navigator.clipboard
          .readText()
          .then((text) => {
            logger.debug("[Terminal] paste via shortcut", { length: text.length });
            if (text) pasteAsUser(term, text);
          })
          .catch((err) => logger.warn("[Terminal] paste via shortcut failed:", err));
        return false;
      }
      return true;
    });

    // Watch themes change, real-time update terminal Coloured
    const observer = new MutationObserver(() => {
      term.options.theme = mergeTerminalTheme(terminalProfileThemeRef.current, { allowChrome: terminalThemeExplicitRef.current });
      term.options.minimumContrastRatio = terminalContrastFloor(isHighContrastRoot(document.documentElement));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-contrast", "style"],
    });

    const { terminalService } = services;
    disposables.push(
      // Interaction is explained: plain URL Not belonging React DOM, must pass xterm link provider from buffer
      // Calculate the click area, then unified to the right side browser pane, Avoid touching the platform directly on the terminal API.
      term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const links = getHttpLinksForTerminalBufferLine(
            term.buffer.active,
            bufferLineNumber,
            term.cols,
          )?.map(
            (link): ILink => ({
              ...link,
              activate(event, text) {
                event.preventDefault();
                logger.debug("[Terminal] open plain http link", { url: text });
                openBrowserUrlRef.current(text);
              },
            }),
          );

          callback(links);
        },
      }),
    );

    // Priority use workspace The path as terminal Working directory, when not set back to HOME
    // The PTY size is taken after the bounded font wait and a re-fit, so wide-glyph cells give the right grid.
    fontsReady
      .then(() => {
        if (disposed) return null;
        try {
          if (isVisibleRef.current && el.clientWidth > 0 && el.clientHeight > 0) {
            resizeRequestStatsRef.current.fit += 1;
            fitAddon.fit();
            lastSentTerminalSizeRef.current = { cols: term.cols, rows: term.rows };
          }
        } catch (error) {
          logger.warn("[Terminal] refit after fonts failed:", error);
        }
        return terminalService.create({
          cols: term.cols,
          rows: term.rows,
          cwd,
          ...(workspaceKey ? { workspaceKey } : {}),
          ...(reattach && !handoffId ? { reattach: true } : {}),
          ...(handoffId ? { handoffId } : {}),
          ...(shellProfileId ? { shellProfileId } : {}),
        });
      })
      .then((created) => {
        if (!created) return;
        const { id, shell, fontFamily, fontSize, theme, themeExplicit, fontFamilySource } = created;
        if (disposed) {
          terminalService.dispose({ id });
          return;
        }

        terminalIdRef.current = id;
        const instance = registerTerminalInstance({
          sessionId,
          created,
          term,
          tracker,
          services,
          workspaceKey: workspaceKey ?? cwd ?? "",
          cwd: cwd ?? "",
          label: labelRef.current,
          surface: "panel",
        });
        disposables.push({ dispose: instance.unregister } as IDisposable);
        if (created.restored?.exited) notificationHandlers.dispose();
        if (created.title) onTitleChangeRef.current?.(sessionId, created.title);
        writeTerminalCreateNotices(term, created, exitedWhileClosedRef.current, scrollbackBudget);
        if (created.restored) onRestoredRef.current?.(sessionId);
        // first fit or ResizeObserver Maybe earlier terminal id ready, first to resize
        // Currently existing pendingTerminalSizeRef; id ready After it must be initiated flush, Otherwise, the same size will be overwhelmed logically.
        flushTerminalServiceResize();
        terminalFontProfiles.set(term, { family: fontFamily || DEFAULT_TERMINAL_FONT_FAMILY, custom: fontFamilySource === "custom" });
        const nextFontSize = normalizeTerminalFontSize(fontSize);
        if (nextFontSize) {
          term.options.fontSize = nextFontSize;
        }
        applyTerminalFont();
        terminalProfileThemeRef.current = theme as ITheme | undefined;
        terminalThemeExplicitRef.current = themeExplicit === true;
        term.options.theme = mergeTerminalTheme(terminalProfileThemeRef.current, { allowChrome: terminalThemeExplicitRef.current });
        const nextShellLabel = formatShellLabel(shell);
        logger.info("[Terminal] shell resolved:", {
          cwd,
          fontFamilySource,
          shell,
          shellLabel: nextShellLabel,
          terminalId: id,
          terminalTabId: sessionId,
        });
        onShellLabelChange(sessionId, nextShellLabel);
        scheduleFitAndResize("init");
        if (isVisibleRef.current) {
          requestFocus();
        }

        const kitty = new KittyGraphicsOverlay(term, {
          reply: (text) => sendTerminalInput((request) => terminalService.write(request), id, text),
          readFile: (request) => terminalService.readGraphicsFile(request),
        });
        disposables.push({ dispose: () => kitty.dispose() });
        disposables.push(
          terminalService.onDynamicData(id)((data) => {
            feedTerminalPasswordOutput(sessionId, data);
            const shown = predictiveEchoRef.current?.output(data) ?? data;
            if (shown) kitty.write(shown, (text) => dimForAppearance(normalizePowerShellReadlineRedraw(text, shell)));
            scrollbackBudget.note(data);
            for (const tap of instance.entry.dataTaps) tap(data);
          }),
        );
        if (terminalService.onDynamicOsc7577Resume) {
          disposables.push(
            terminalService.onDynamicOsc7577Resume(id)((payload) => {
              onOsc7577ResumeRef.current(payload);
            }),
          );
        }
        if (terminalService.getLatestOsc7577Resume) {
          void terminalService
            .getLatestOsc7577Resume({ id })
            .then((payload) => {
              if (!disposed && payload) onOsc7577ResumeRef.current(payload);
            })
            .catch(() => undefined);
        }
        // Row 3197: write the welcome-wizard command only after the output subscription is live,
        // so the shell's echo appears at the prompt. Nothing is executed here.
        if (initialInput) {
          void writeTerminalInitialInput(
            (request) => terminalService.write(request),
            id,
            initialInput,
          ).then((written) => {
            if (written) onInitialInputConsumed?.(sessionId);
          });
        }

        disposables.push(
          terminalService.onDynamicExit(id)((exitCode) => {
            notificationHandlers.dispose();
            const exitHandler = exitHandlerRef.current;
            logger.info("[Terminal] terminal session exited", {
              autoClose: Boolean(exitHandler),
              exitCode,
              terminalId: id,
              terminalTabId: sessionId,
            });
            if (exitHandler) {
              exitHandler(sessionId, exitCode);
              return;
            }

            // side pane Terminal Not the bottom tab registry, not communicated onExit Continue to keep the removal notice.
            writeTerminalOutput(term, scrollbackBudget, `\r\n${exitedMessageRef.current}\r\n`);
          }),
        );

        disposables.push(
          term.onData((data) => {
            predictiveEchoRef.current?.input(data);
            sendTerminalInput((request) => terminalService.write(request), id, data);
            feedTerminalPasswordInput(sessionId, data);
            if (inputGate.isUserInput()) {
              onInputRef.current?.(sessionId, data);
              recordTerminalActivity(workspaceKey, cwd);
            }
          }),
        );
      })
      .catch((error) => {
        // Not received before create() The rejection mode, the terminal start failure will become directly Uncaught Promise.
        // Here is a clear record of errors, and in the terminal area informs the user, which is easy to locate at the end of the day shell or cwd There was a problem.
        if (disposed) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.error("[Terminal] failed to create terminal:", error);
        writeTerminalOutput(term, scrollbackBudget, `\r\n[Terminal failed to start]\r\n${message}\r\n`);
      });

    let resizeRAF = 0;
    const resizeObserver = new ResizeObserver(() => {
      if (!isVisibleRef.current) return;
      if (resizeRAF) cancelAnimationFrame(resizeRAF);
      resizeRAF = requestAnimationFrame(() => scheduleFitAndResize("observer"));
    });
    resizeObserver.observe(el);

    return () => {
      disposed = true;
      observer.disconnect();
      resizeObserver.disconnect();
      clearResizeThrottleTimer();
      if (resizeRAF) cancelAnimationFrame(resizeRAF);
      if (resizeRAFRef.current) cancelAnimationFrame(resizeRAFRef.current);
      if (focusRAFRef.current) cancelAnimationFrame(focusRAFRef.current);
      pendingTerminalSizeRef.current = null;
      lastSentTerminalSizeRef.current = null;
      resizeInFlightRef.current = false;
      for (const d of disposables) d.dispose();
      if (terminalIdRef.current) {
        terminalService.dispose({ id: terminalIdRef.current });
      }
      terminalIdRef.current = undefined;
      fitAddonRef.current = null;
      inputGate.dispose();
      disposeBlockTracker(term);
      predictiveEchoRef.current?.discard();
      predictiveEchoRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [
    applyTerminalFont,
    clearResizeThrottleTimer,
    cwd,
    onShellLabelChange,
    requestFocus,
    scheduleFitAndResize,
    flushTerminalServiceResize,
    services,
    sessionId,
    persistentKey,
    workspaceKey,
    reattach,
  ]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !searchAddon) return;
    const target = {
      isOpen: () => searchOpenRef.current,
      run: (action: "open" | "next" | "previous") => {
        searchSeqRef.current += 1;
        setSearchCommand({ kind: action === "open" ? "focus" : action, seq: searchSeqRef.current });
      },
      openWithQuery: (query: string) => {
        searchSeqRef.current += 1;
        setSearchCommand({ kind: "focus", seq: searchSeqRef.current, query });
      },
    };
    searchKeyTargets.set(term, target);
    // Row 2386: the unified search opens this terminal at a query from the Command Center.
    const registryEntry = terminalInstanceRegistry.get(sessionId);
    if (registryEntry) {
      registryEntry.openSearch = (query: string) => {
        searchSeqRef.current += 1;
        setSearchCommand({ kind: "focus", seq: searchSeqRef.current, query });
      };
    }
    // Edit ▸ Find in the native menu reaches the focused terminal through this registration.
    const sessionElement = containerRef.current?.closest("[data-terminal-session]");
    const unregisterMenuTarget = sessionElement ? registerTerminalSearchTarget(sessionElement, target) : undefined;
    return () => {
      if (searchKeyTargets.get(term) === target) searchKeyTargets.delete(term);
      const entry = terminalInstanceRegistry.get(sessionId);
      if (entry) delete entry.openSearch;
      unregisterMenuTarget?.();
    };
  }, [searchAddon]);

  useEffect(() => {
    const entry = terminalInstanceRegistry.get(sessionId);
    if (entry && label && entry.label !== label) {
      entry.label = label;
      terminalInstanceRegistry.touch();
    }
  }, [label, sessionId]);

  /** The block under the pointer when the context menu opens. */
  const handleContextMenuCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    const term = termRef.current;
    setSelectionAtMenu(term?.hasSelection() ?? false);
    const tracker = term ? blockTrackers.get(term)?.tracker : undefined;
    if (!term || !tracker) {
      setContextBlockId(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const row = Math.floor(((event.clientY - rect.top) / Math.max(1, rect.height)) * term.rows);
    const block = tracker.blockAtLine(term.buffer.active.viewportY + Math.max(0, row));
    setContextBlockId(block && block.status !== "running" ? block.id : null);
  };

  const contextBlockAction = (action: "command" | "output" | "bookmark" | "ask") => {
    const term = termRef.current;
    const tracker = term ? blockTrackers.get(term)?.tracker : undefined;
    const block = contextBlockId && tracker ? tracker.getBlock(contextBlockId) : undefined;
    if (!term || !tracker || !block) return;
    if (action === "command" || action === "output") {
      void copyBlock(tracker, block, action).catch((err) => logger.warn("[Terminal] copy block failed:", err));
      return;
    }
    terminalInstanceRegistry.getByTerm(term)?.request(action === "bookmark" ? { kind: "bookmarkBlock", blockId: block.id } : { kind: "askBlock", blockId: block.id });
  };

  const closeSearch = useCallback(() => {
    setSearchCommand(null);
    termRef.current?.focus();
  }, []);

  const handleCopy = () => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    void navigator.clipboard.writeText(term.getSelection()).catch((err) => {
      logger.warn("[Terminal] copy via context menu failed:", err);
    });
  };

  const handleAddSelectionToChat = () => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    terminalInstanceRegistry.getByTerm(term)?.request({ kind: "addSelection", text: term.getSelection() });
  };

  const handlePaste = () => {
    const term = termRef.current;
    if (!term) return;
    navigator.clipboard
      .readText()
      .then((text) => {
        if (text) pasteAsUser(term, text);
      })
      .catch((err) => logger.warn("[Terminal] paste via context menu failed:", err));
  };

  const handlePasteOneLine = () => {
    const term = termRef.current;
    if (!term) return;
    navigator.clipboard
      .readText()
      .then((text) => {
        const line = pasteAsOneLine(text);
        if (line) pasteAsUser(term, line);
      })
      .catch((err) => logger.warn("[Terminal] paste as one line failed:", err));
  };

  const handleOsc52Decision = (mode: "allow-once" | "always-allow" | "deny-once" | "always-deny") => {
    const request = pendingOsc52Request;
    setPendingOsc52Request(null);
    if (!request) return;
    if (mode === "always-allow" || mode === "always-deny") {
      const decision = mode === "always-allow" ? "allow" : "deny";
      void services.terminalService.setOsc52HostConsent?.({ hostId: request.hostId, decision }).catch((err) => {
        logger.warn("[Terminal] failed to persist OSC 52 host consent:", err);
      });
    }
    if (mode === "allow-once" || mode === "always-allow") {
      void navigator.clipboard.writeText(request.text).catch((err) => {
        logger.warn("[Terminal] OSC 52 clipboard write failed:", err);
      });
    }
  };

  const handleOsc7577ResumeAccept = (target: Osc7577ResumeHandoffTarget) => {
    setPendingOsc7577Resume(null);
    if (!target.workspacePath) return;
    requestOpenTaskForApproval({
      taskId: target.sessionId,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      openWorkspaceIfMissing: true,
    });
  };

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col" data-terminal-session="">
    <TerminalNeedsInputBadge sessionId={sessionId} variant="pane" />
    <TerminalPasswordIndicator sessionId={sessionId} />
    {pendingOsc52Request ? (
      <TerminalOsc52ConsentBanner
        request={pendingOsc52Request}
        onAllowOnce={() => handleOsc52Decision("allow-once")}
        onAlwaysAllow={() => handleOsc52Decision("always-allow")}
        onDenyOnce={() => handleOsc52Decision("deny-once")}
        onAlwaysDeny={() => handleOsc52Decision("always-deny")}
      />
    ) : null}
    {pendingOsc7577Resume ? (
      <TerminalOsc7577ResumeBanner
        target={pendingOsc7577Resume}
        onResume={handleOsc7577ResumeAccept}
        onDismiss={() => setPendingOsc7577Resume(null)}
      />
    ) : null}
    {searchAddon && searchCommand ? (
      <TerminalSearchBar addon={searchAddon} command={searchCommand} onClose={closeSearch} />
    ) : null}
    <QuietScrollFrame
      className="flex min-h-0 w-full flex-1 flex-col"
      viewportSelector=".xterm-viewport"
      surface="terminal"
    >
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={containerRef}
          onContextMenuCapture={handleContextMenuCapture}
          onFocusCapture={() => acknowledgeTerminalAgentNeedsInput(sessionId)}
          onMouseDown={() => acknowledgeTerminalAgentNeedsInput(sessionId)}
          className="terminal-xterm-shell min-h-0 w-full flex-1 overflow-hidden"
        />
      </ContextMenuTrigger>
      <ContextMenuContent>
        {contextBlockId ? (
          <>
            <ContextMenuItem onSelect={() => contextBlockAction("command")}>
              <Copy className="mr-2 h-4 w-4" />
              Copy Command
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => contextBlockAction("output")}>
              <Copy className="mr-2 h-4 w-4" />
              Copy Output
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => contextBlockAction("bookmark")}>
              <Bookmark className="mr-2 h-4 w-4" />
              Bookmark Block
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => contextBlockAction("ask")}>
              <MessageSquare className="mr-2 h-4 w-4" />
              Ask Orvlet About This Output
            </ContextMenuItem>
          </>
        ) : null}
        <ContextMenuItem onSelect={handleCopy}>
          <Copy className="mr-2 h-4 w-4" />
          {intl.formatMessage({ id: "terminal.contextMenu.copy" })}
        </ContextMenuItem>
        <ContextMenuItem onSelect={handleAddSelectionToChat} disabled={!selectionAtMenu} data-testid="terminal-add-selection-to-chat">
          <MessageSquare className="mr-2 h-4 w-4" />
          Add selection to chat
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => termRef.current?.selectAll()} data-testid="terminal-select-all">
          Select all
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => termRef.current?.scrollToBottom()} data-testid="terminal-jump-latest-menu">
          Jump to latest
        </ContextMenuItem>
        <ContextMenuItem onSelect={handlePaste}>
          <ClipboardPaste className="mr-2 h-4 w-4" />
          {intl.formatMessage({ id: "terminal.contextMenu.paste" })}
        </ContextMenuItem>
        <ContextMenuItem onSelect={handlePasteOneLine}>
          <ClipboardPaste className="mr-2 h-4 w-4" />
          Paste as One Line
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    </QuietScrollFrame>
    {scrolledUp ? (
      <button
        type="button"
        data-testid="terminal-jump-latest"
        className="absolute bottom-3 right-4 z-10 rounded-full border border-border bg-surface px-3 py-1 text-ui-sm text-foreground shadow-sm hover:bg-surface-hover"
        onClick={() => termRef.current?.scrollToBottom()}
      >
        Jump to latest
      </button>
    ) : null}
    <TerminalWorkbenchLayer sessionId={sessionId} workspacePath={cwd} workspaceKey={workspaceKey} />
    </div>
  );
}
