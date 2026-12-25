// The TUI's owner of its preferences state (specs/tui.md): the resolved preferences, the Vim input
// state, this session's cost, terminal title, and notifications. The CLI owns the file; results of
// preference commands carry the saved changes.
import type { SessionEvent, TuiGitStatus } from "@orvlet/contracts";
import React from "react";
import {
  shouldSendTuiNotification,
  resolveTuiNotificationMethod,
  tuiApprovalNotification,
  tuiNotificationSequence,
  tuiNotificationText,
  tuiTurnEndNotification,
  type TuiNotificationKind,
  type TuiTerminalFocus,
} from "./app-notifications.js";
import { applyTuiPreferenceChanges, resolveTuiPreferences, type TuiPreferences } from "./app-preferences.js";
import { accumulateTuiSessionCost, EMPTY_TUI_SESSION_COST, type TuiSessionCost } from "./app-session-cost.js";
import { setTuiSyntaxTheme } from "./app-shiki-highlighter.js";
import { setActiveTuiCommandOutput } from "./app-command-output.js";
import { activeTuiTheme, setActiveTuiLook, setActiveTuiSeasonalTheme } from "./theme/index.js";
import { accumulateTuiThroughput, EMPTY_TUI_THROUGHPUT, type TuiThroughput } from "./app-throughput.js";
import { useTuiStatusScript, type TuiStatusScriptDisplay } from "./app-status-script.js";
import { useTuiGitStatus } from "./app-git-status.js";
import { useTuiTerminalTitle } from "./app-terminal-title.js";
import { INITIAL_TUI_VIM_STATE, setTuiVimEnabled, type TuiVimState } from "./app-vim.js";
import type { TuiOptions, TuiSubmitPromptResult } from "./types.js";
import { createHerdrReporter, herdrStateForTui } from "./herdr-report.js";
import { createTuiProgramStatusReporter, tuiProgramState } from "./program-status-report.js";

export interface TuiPreferencesController {
  preferences: TuiPreferences;
  /** Problems with the preferences file, for the status bar. */
  problems: readonly string[];
  vim: TuiVimState;
  /** The latest Vim state, for the key handler. */
  vimRef: React.MutableRefObject<TuiVimState>;
  setVim: (action: React.SetStateAction<TuiVimState>) => void;
  cost: TuiSessionCost;
  /** Generation speed of the main session's recent requests (the `speed` item). */
  throughput: TuiThroughput;
  statusScript: TuiStatusScriptDisplay;
  /** Fresh branch, changes and pull request for the status line items that show them. */
  gitStatus?: TuiGitStatus;
  observeEvent: (event: SessionEvent) => void;
  applyResult: (result: TuiSubmitPromptResult) => void;
  toggleVim: () => boolean;
  /** The toggleRaw key and leader `r`: raw scrollback for this session only (`/raw` saves it). */
  toggleRaw: () => boolean;
  /** A turn's result arrived (specs/tui.md, "Notifications"). */
  notifyTurnFinished: () => void;
}

export function useTuiPreferencesController(
  options: TuiOptions,
  input: {
    approvalsWaiting: number;
    /** The first waiting request is a question (input) rather than a tool approval. */
    inputWaiting?: boolean;
    busy: boolean;
    model: string;
    effort: string;
    mode?: string;
    contextUsed?: number;
    contextWindow?: number;
    /** The last turn's error, if it failed (OSC 7501 `error`). */
    lastError?: string;
    abortControllerRef: React.MutableRefObject<AbortController | undefined>;
    /** The preferences file's problems are shown once, when the screen opens. */
    setStatus: (status: string) => void;
    setStatusDetails: (details: string[]) => void;
  },
): TuiPreferencesController {
  const initial = React.useMemo(
    () => resolveTuiPreferences({ ...options.preferences, ...(options.look ? { look: options.look } : {}) }),
    [options.look, options.preferences],
  );
  const [preferences, setPreferences] = React.useState(initial.preferences);
  const [vim, setVimState] = React.useState<TuiVimState>(INITIAL_TUI_VIM_STATE);
  // Keys can arrive faster than React renders (a paste, a fast typist): the key handler reads and
  // writes the latest state through this ref, and the state only drives the display.
  const vimRef = React.useRef<TuiVimState>(INITIAL_TUI_VIM_STATE);
  const setVim = React.useCallback((action: React.SetStateAction<TuiVimState>) => {
    const next = typeof action === "function" ? action(vimRef.current) : action;
    vimRef.current = next;
    setVimState(next);
  }, []);
  const [statusScriptOwnerRevision, setStatusScriptOwnerRevision] = React.useState(0);
  const [cost, setCost] = React.useState<TuiSessionCost>(EMPTY_TUI_SESSION_COST);
  const [throughput, setThroughput] = React.useState<TuiThroughput>(EMPTY_TUI_THROUGHPUT);
  const problems = React.useMemo(
    () => [...(options.preferenceProblems ?? []), ...initial.problems],
    [initial.problems, options.preferenceProblems],
  );

  React.useEffect(() => setTuiSyntaxTheme(preferences.syntaxTheme), [preferences.syntaxTheme]);
  // The controller owns the running look; the theme module holds its render-time copy
  // (specs/tui-retro-look.md). Written during render so this frame already draws it.
  setActiveTuiLook(preferences.look);
  setActiveTuiSeasonalTheme(preferences.seasonalTheme);
  // Likewise the command-output setting: existing commands re-render with the new amount (row 1858).
  setActiveTuiCommandOutput(preferences.commandOutput);
  React.useEffect(() => {
    options.setTerminalBackgroundColor?.(activeTuiTheme().background);
  }, [options, preferences.look, preferences.seasonalTheme, preferences.syntaxTheme]);
  useTuiTerminalTitle(options.setTerminalTitle, preferences.terminalTitle, {
    workspaceDirectory: options.workspaceDirectory,
    model: input.model,
    busy: input.busy,
    approvalsWaiting: input.approvalsWaiting,
    inputWaiting: input.inputWaiting === true,
  });

  const statusScript = useTuiStatusScript(options.runStatusLineScript, preferences.statusLineScript, {
    version: 1, workspaceDirectory: options.workspaceDirectory ?? "", model: input.model,
    effort: input.effort, mode: input.mode, busy: input.busy, approvalsWaiting: input.approvalsWaiting,
    contextUsed: input.contextUsed, contextWindow: input.contextWindow, sessionCost: cost.costUsd,
    branch: options.workspaceGitBranch,
  }, statusScriptOwnerRevision);

  const gitStatus = useTuiGitStatus(options.loadGitStatus, preferences.statusLine, input.busy);

  const focusRef = React.useRef<TuiTerminalFocus>("unknown");
  React.useEffect(
    () =>
      options.subscribeTerminalFocus?.((focus) => {
        focusRef.current = focus;
      }),
    [options],
  );

  const notificationsRef = React.useRef(preferences.notifications);
  notificationsRef.current = preferences.notifications;
  const notify = React.useCallback(
    (kind: TuiNotificationKind | undefined) => {
      const setting = notificationsRef.current;
      if (!kind || !shouldSendTuiNotification(setting.when, focusRef.current)) return;
      const post = options.postMacosNotification;
      const method = resolveTuiNotificationMethod(setting.method, options.terminalEnv ?? {}, { macos: post !== undefined });
      if (method === "macos" && post) {
        // Never awaited by the screen; a banner that could not be posted falls back to the bell.
        const bell = () => options.writeTerminalNotification?.(tuiNotificationSequence("bell", kind));
        void post({ title: "Orvlet", text: tuiNotificationText(kind) }).then((posted) => {
          if (!posted) bell();
        }, bell);
        return;
      }
      options.writeTerminalNotification?.(tuiNotificationSequence(method, kind));
    },
    [options],
  );
  // herdr pane reporting (specs/herdr-integration.md): only inside a herdr pane; ORVLET_HERDR_REPORT=off
  // turns it off.
  const herdrRef = React.useRef(
    createHerdrReporter({ env: process.env, preference: process.env.ORVLET_HERDR_REPORT === "off" ? "off" : "auto" }),
  );
  const herdrReportedRef = React.useRef(false);
  React.useEffect(() => {
    const reporter = herdrRef.current;
    const state = herdrStateForTui({
      busy: input.busy,
      approvalsWaiting: input.approvalsWaiting,
      reportedBefore: herdrReportedRef.current,
    });
    if (!reporter || !state) return;
    reporter.report(state);
    herdrReportedRef.current = true;
  }, [input.busy, input.approvalsWaiting]);
  React.useEffect(() => () => herdrRef.current?.release(), []);
  // OSC 7501 program status (specs/program-status-osc7501.md): idle at start, then one report per change.
  const programStatusRef = React.useRef(
    createTuiProgramStatusReporter(options.programStatusReports, options.writeTerminalNotification),
  );
  const turnEndedRef = React.useRef<"idle" | "done" | "error">("idle");
  const wasBusyRef = React.useRef(false);
  React.useEffect(() => {
    const reporter = programStatusRef.current;
    if (!reporter) return;
    if (input.busy) turnEndedRef.current = "idle";
    else if (input.lastError) turnEndedRef.current = "error";
    else if (wasBusyRef.current && turnEndedRef.current !== "done") turnEndedRef.current = "idle";
    wasBusyRef.current = input.busy;
    reporter.set(tuiProgramState({ busy: input.busy, approvalsWaiting: input.approvalsWaiting, ended: turnEndedRef.current }));
  }, [input.busy, input.approvalsWaiting, input.lastError]);
  React.useEffect(() => () => programStatusRef.current?.close(), []);
  const approvalsRef = React.useRef(0);
  React.useEffect(() => {
    notify(tuiApprovalNotification(approvalsRef.current, input.approvalsWaiting));
    approvalsRef.current = input.approvalsWaiting;
  }, [input.approvalsWaiting, notify]);
  /** Called when a turn's result arrives; the turn's controller tells an interrupted turn apart. */
  const notifyTurnFinished = React.useCallback(() => {
    if (input.abortControllerRef.current?.signal.aborted !== true) turnEndedRef.current = "done";
    notify(tuiTurnEndNotification(input.abortControllerRef.current?.signal.aborted === true));
  }, [input.abortControllerRef, notify]);

  const observeEvent = React.useCallback(
    (event: SessionEvent) => {
      const mainSessionId = options.getMainSessionId?.();
      setCost((current) => accumulateTuiSessionCost(current, event, mainSessionId));
      setThroughput((current) => accumulateTuiThroughput(current, event, mainSessionId));
    },
    [options],
  );

  const applyResult = React.useCallback((result: TuiSubmitPromptResult) => {
    const changes = result.tuiPreferences;
    if (changes) {
      setPreferences((current) => applyTuiPreferenceChanges(current, changes));
      if (changes.vimMode === false) setVim((state) => setTuiVimEnabled(state, false));
    }
    if (result.resetSessionProjection) {
      setCost(EMPTY_TUI_SESSION_COST);
      setThroughput(EMPTY_TUI_THROUGHPUT);
      setStatusScriptOwnerRevision((revision) => revision + 1);
    }
  }, []);

  const vimEnabledRef = React.useRef(preferences.vimMode);
  vimEnabledRef.current = preferences.vimMode;
  /** The toggleVim key: for this session only (the file is changed by /vim). */
  const toggleVim = React.useCallback((): boolean => {
    const enabled = !vimEnabledRef.current;
    vimEnabledRef.current = enabled;
    setPreferences((current) => ({ ...current, vimMode: enabled }));
    setVim((state) => setTuiVimEnabled(state, enabled));
    return enabled;
  }, []);

  const rawRef = React.useRef(preferences.rawScrollback);
  rawRef.current = preferences.rawScrollback;
  const toggleRaw = React.useCallback((): boolean => {
    const enabled = !rawRef.current;
    rawRef.current = enabled;
    setPreferences((current) => ({ ...current, rawScrollback: enabled }));
    return enabled;
  }, []);

  const statusRef = React.useRef(input);
  React.useEffect(() => {
    if (problems.length === 0) return;
    statusRef.current.setStatus(problems[0] ?? "");
    statusRef.current.setStatusDetails([...problems]);
  }, [problems]);

  return {
    preferences,
    problems,
    vim,
    vimRef,
    setVim,
    cost,
    throughput,
    statusScript,
    gitStatus,
    observeEvent,
    applyResult,
    toggleVim,
    toggleRaw,
    notifyTurnFinished,
  };
}

/** Routes results and session events through the preferences owner as well. */
export function useTuiPreferenceBindings(
  prefs: TuiPreferencesController,
  baseApplyResult: (result: TuiSubmitPromptResult, preserveTurnState?: boolean) => void,
  observeSubagentEvent: ((event: SessionEvent) => void) | undefined,
): {
  applyResult: (result: TuiSubmitPromptResult, preserveTurnState?: boolean) => void;
  observeSessionEvent: (event: SessionEvent) => void;
} {
  const { applyResult: applyPreferencesResult, notifyTurnFinished, observeEvent } = prefs;
  const applyResult = React.useCallback(
    (result: TuiSubmitPromptResult, preserveTurnState?: boolean) => {
      applyPreferencesResult(result);
      baseApplyResult(result, preserveTurnState);
      // A failed local command still has a displayable result, but is not a successful turn.
      if (!preserveTurnState && result.exitCode !== 1) notifyTurnFinished();
    },
    [applyPreferencesResult, baseApplyResult, notifyTurnFinished],
  );
  const observeSessionEvent = React.useCallback(
    (event: SessionEvent) => {
      observeSubagentEvent?.(event);
      observeEvent(event);
    },
    [observeEvent, observeSubagentEvent],
  );
  return { applyResult, observeSessionEvent };
}
