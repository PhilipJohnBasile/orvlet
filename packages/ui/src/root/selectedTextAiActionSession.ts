// One selected-text AI action at a time (row 1409, specs/selected-text-ai-actions-v153-row-1409.md):
// wait for a ready workspace, generate with its model, then wait for the user to choose Replace
// selection or Don't replace. Only Replace returns text to Main, and only when Main witnessed the
// requesting app's selection; Main then confirms it is still current before macOS replaces it
// ("replacing" until Main's outcome, "notReplaced" when it was not). Every other ending returns
// nothing, so the calling app's selection stays unchanged. Pure state, no React, no I/O of its own.
import type {
  SelectedTextAiActionCompletion,
  SelectedTextAiActionRequest,
  SelectedTextAiReplaceOutcome,
  SelectedTextAiReplaceTarget,
} from "@orvlet/shared/selected-text-ai-actions";

export type SelectedTextAiActionPhase = "waiting" | "generating" | "review" | "replacing" | "notReplaced";

export interface SelectedTextAiActionView {
  request: SelectedTextAiActionRequest;
  phase: SelectedTextAiActionPhase;
  /** The generated text, present from the review phase on. */
  result?: string;
  /** Why nothing was replaced, in the notReplaced phase. */
  notice?: string;
}

/** Whether Replace selection can be offered for a request. Pure. */
export function canReplaceSelection(request: SelectedTextAiActionRequest): boolean {
  return request.replaceTarget?.available === true;
}

/** Why Replace selection is not offered, in English. Pure. */
export function replaceUnavailableMessage(target: SelectedTextAiReplaceTarget | undefined): string {
  if (target?.available) return "";
  const app = target?.appName ?? "the other app";
  switch (target?.reason) {
    case "accessibility_missing":
      return "Replacing a selection needs Accessibility, so Orvlet can confirm the selection is unchanged. Allow Orvlet under Accessibility in Computer Use settings, or copy the result.";
    case "orvlet_frontmost":
      return "This action was started from Orvlet itself, so Orvlet cannot replace the selection. Copy the result instead.";
    case "secure":
      return `The selection in ${app} is in a password field, so Orvlet will not replace it. Copy the result instead.`;
    default:
      return `Orvlet could not confirm the selection in ${app}, so it cannot replace it. Copy the result instead.`;
  }
}

/** Why Main did not hand a Replace to the Service, in English. Pure. */
export function notReplacedMessage(outcome: SelectedTextAiReplaceOutcome): string {
  const app = outcome.appName ?? "the other app";
  switch (outcome.reason) {
    case "selection_changed":
      return `The selection in ${app} changed after you chose the action, so nothing was replaced.`;
    case "no_longer_current":
      return "The action was changed or turned off, so nothing was replaced.";
    default:
      return `Orvlet could not confirm the selection in ${app}, so nothing was replaced.`;
  }
}

export interface SelectedTextAiActionSessionDeps {
  /** Sends the one answer for a request to Main (`result: null` means "do not replace"). */
  complete(completion: SelectedTextAiActionCompletion): void;
  /** Generates the validated replacement text, or throws; aborted through `signal`. */
  generate(request: SelectedTextAiActionRequest, signal: AbortSignal): Promise<string>;
  isEnabled(): boolean;
  /** A workspace with a ready Host is selected. */
  isReady(): boolean;
  notify(message: string, variant: "warning" | "info"): void;
  onChange(view: SelectedTextAiActionView | null): void;
  /** How long a request waits for a ready workspace (cold start); default 30 seconds. */
  readyTimeoutMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const SELECTED_TEXT_AI_READY_TIMEOUT_MS = 30_000;

export class SelectedTextAiActionSession {
  private current: {
    view: SelectedTextAiActionView;
    controller: AbortController;
    readyTimer?: unknown;
    /** Main already has this request's one answer. */
    answered?: boolean;
  } | null = null;

  constructor(private readonly deps: SelectedTextAiActionSessionDeps) {}

  /** A new request from Main. A second request while one is open is answered with nothing. */
  receive(request: SelectedTextAiActionRequest): void {
    if (!this.deps.isEnabled() || this.current) {
      this.deps.complete({ requestId: request.requestId, result: null });
      return;
    }
    const controller = new AbortController();
    this.current = { view: { request, phase: "waiting" }, controller };
    this.publish();
    if (this.deps.isReady()) {
      this.start();
      return;
    }
    const setTimer = this.deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.current.readyTimer = setTimer(() => {
      if (this.current?.view.request.requestId !== request.requestId || this.current.view.phase !== "waiting") return;
      this.deps.notify("Open a ready workspace and select a model before running this action.", "warning");
      this.finish(null);
    }, this.deps.readyTimeoutMs ?? SELECTED_TEXT_AI_READY_TIMEOUT_MS);
  }

  /** Call when the workspace or its Host may have become ready. */
  readinessChanged(): void {
    if (this.current?.view.phase === "waiting" && this.deps.isReady()) this.start();
  }

  /**
   * The user chose Replace selection for the result on screen. The dialog stays open until Main
   * says whether the selection was still current.
   */
  replace(requestId: string): void {
    const current = this.current;
    if (!current || current.view.request.requestId !== requestId || current.view.phase !== "review") return;
    if (!canReplaceSelection(current.view.request) || current.view.result === undefined) return;
    current.answered = true;
    current.view = { ...current.view, phase: "replacing" };
    this.deps.complete({ requestId, result: current.view.result ?? null });
    this.publish();
  }

  /** Main's answer to Replace selection: close when handed to the Service, else say why not. */
  replaceOutcome(outcome: SelectedTextAiReplaceOutcome): void {
    const current = this.current;
    if (!current || current.view.request.requestId !== outcome.requestId || current.view.phase !== "replacing") return;
    if (outcome.replaced) {
      this.clear();
      this.publish();
      return;
    }
    current.view = { ...current.view, phase: "notReplaced", notice: notReplacedMessage(outcome) };
    this.publish();
  }

  /** The user chose Don't replace, Close, or closed the dialog. Generation, if running, is cancelled. */
  decline(requestId: string): void {
    if (this.current?.view.request.requestId !== requestId) return;
    this.finish(null);
  }

  /** Main gave up (deadline, window or Service gone): close without answering. */
  cancelledByMain(requestId: string): void {
    const current = this.current;
    if (!current || current.view.request.requestId !== requestId) return;
    this.clear();
    current.controller.abort();
    this.deps.notify("The app that asked stopped waiting. Nothing was replaced.", "info");
    this.publish();
  }

  dispose(): void {
    if (this.current) this.finish(null);
  }

  private start(): void {
    const current = this.current;
    if (!current || current.view.phase !== "waiting") return;
    this.clearReadyTimer();
    current.view = { request: current.view.request, phase: "generating" };
    this.publish();
    const { request } = current.view;
    void this.deps.generate(request, current.controller.signal).then(
      (result) => {
        if (this.current !== current || current.controller.signal.aborted) return;
        current.view = { request, phase: "review", result };
        this.publish();
      },
      () => {
        if (this.current !== current || current.controller.signal.aborted) return;
        this.deps.notify("The selected-text action failed. The original selection was left unchanged.", "warning");
        this.finish(null);
      },
    );
  }

  private finish(result: string | null): void {
    const current = this.current;
    if (!current) return;
    this.clear();
    // Abort an unfinished generation; a finished one ignores the signal.
    current.controller.abort();
    if (!current.answered) this.deps.complete({ requestId: current.view.request.requestId, result });
    this.publish();
  }

  private clear(): void {
    this.clearReadyTimer();
    this.current = null;
  }

  private clearReadyTimer(): void {
    if (this.current?.readyTimer === undefined) return;
    (this.deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.current.readyTimer);
    this.current.readyTimer = undefined;
  }

  private publish(): void {
    this.deps.onChange(this.current ? { ...this.current.view } : null);
  }
}
