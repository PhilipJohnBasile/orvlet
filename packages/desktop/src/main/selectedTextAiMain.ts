// Selected-text AI actions (row 1409, specs/selected-text-ai-actions-v153-row-1409.md). Main owns the
// private Services socket, the request correlation with one Host-owning window and the installed
// Services workflows. The renderer owns the review dialog and runs inference through the
// workspace's own Host; nothing here stores, logs or inspects the selection or the result.
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PlatformChannels } from "@orvlet/shared";
import {
  selectedTextAiActionsSchema,
  type SelectedTextAiAction,
  type SelectedTextAiActionCompletion,
  type SelectedTextAiActionRequest,
  type SelectedTextAiReplaceOutcome,
  type SelectedTextAiReplaceTarget,
} from "@orvlet/shared/selected-text-ai-actions";
import { sameFocusedSelection, type FocusedSelectionReading } from "./computerUse/computerUseFocusedSelection.js";
import { createSelectedTextAiActionBroker, type SelectedTextAiDispatchOutcome } from "./selectedTextAiActionBroker.js";
import { createSelectedTextAiActionCompletionRouter } from "./selectedTextAiActionCompletionRouter.js";
import { installSelectedTextAiServices } from "./selectedTextAiServices.js";

/** macOS limits a Unix socket path (`sun_path`) to 104 bytes including the terminator. */
const UNIX_SOCKET_PATH_MAX_BYTES = 103;

/** The window a request is shown in: a Host-owning main window. */
export interface SelectedTextAiTargetWindow {
  readonly webContentsId: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  /** Shows and focuses the window; never called in background acceptance mode. */
  reveal(): void;
  /** Calls `listener` once when the window or its renderer goes away; returns an unsubscribe. */
  onGone(listener: () => void): () => void;
}

export interface SelectedTextAiMainOptions {
  platform: NodeJS.Platform;
  tempDir: string;
  userDataDir: string;
  homeDir: string;
  execPath: string;
  uid: number;
  isPackaged: boolean;
  backgroundAcceptance: boolean;
  resolveTargetWindow(): SelectedTextAiTargetWindow | null;
  isHostOwner(webContentsId: number): boolean;
  /**
   * Reads the focused selection of `target`, or of the app in front (Computer Use helper, read only,
   * never prompts). Absent: Replace selection is never offered, because it cannot be confirmed.
   */
  readFocusedSelection?(target?: { pid: number; appName: string }): Promise<FocusedSelectionReading>;
  requestTimeoutMs?: number;
  refreshServicesIndex?: () => void;
  logger: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface SelectedTextAiSettings {
  sendToOrvletServices?: boolean;
  selectedTextAiActions?: unknown;
}

export interface SelectedTextAiMain {
  readonly socketPath: string;
  start(): Promise<void>;
  /** Applies saved settings; installs or removes Services only in a packaged macOS build. */
  applySettings(settings: SelectedTextAiSettings): Promise<void>;
  /** A renderer's answer; accepted once, from the window the request was sent to. */
  complete(completion: SelectedTextAiActionCompletion, senderWebContentsId: number): boolean;
  dispose(): Promise<void>;
}

/** `<temp>/orvlet-selected-text-<uid>/<16 hex of sha256(userData)>.sock`. Pure. */
export function selectedTextAiSocketPath(tempDir: string, userDataDir: string, uid: number): string {
  const key = createHash("sha256").update(userDataDir).digest("hex").slice(0, 16);
  return join(tempDir, `orvlet-selected-text-${uid}`, `${key}.sock`);
}

/** Creates the socket directory private to `uid`, or refuses one that is not. */
export async function ensurePrivateSocketDirectory(directory: string, uid: number): Promise<void> {
  await mkdir(directory, { recursive: false, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error("The selected-text Service socket directory is not private to this user.");
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

type SelectionWitness = Extract<FocusedSelectionReading, { kind: "selection" }>;

/** Why a reading cannot witness the delivered selection; null when it can. Pure. */
export function selectionWitnessRefusal(
  reading: FocusedSelectionReading,
  selectedText: string,
): SelectedTextAiReplaceTarget | null {
  if (reading.kind === "unavailable") {
    return { available: false, reason: reading.reason, ...(reading.appName ? { appName: reading.appName } : {}) };
  }
  if (reading.sha256 !== sha256Hex(selectedText)) {
    return { available: false, reason: "selection_mismatch", appName: reading.appName };
  }
  return null;
}

function sameAction(left: SelectedTextAiAction, right: SelectedTextAiAction): boolean {
  return left.id === right.id && left.name === right.name && left.prompt === right.prompt;
}

export function createSelectedTextAiMain(options: SelectedTextAiMainOptions): SelectedTextAiMain {
  const socketPath = selectedTextAiSocketPath(options.tempDir, options.userDataDir, options.uid);
  let enabled = false;
  let actions: SelectedTextAiAction[] = [];
  let installedKey: string | null = null;
  let started = false;
  const router = createSelectedTextAiActionCompletionRouter(options.isHostOwner);

  // Witnesses the requesting app's selection before Orvlet comes forward (spec, "Replacing only the
  // reviewed selection"): the app in front, its focused element, range and selected-text digest.
  const witnessSelection = async (
    selectedText: string,
  ): Promise<{ witness: SelectionWitness | null; replaceTarget: SelectedTextAiReplaceTarget }> => {
    if (!options.readFocusedSelection) {
      return { witness: null, replaceTarget: { available: false, reason: "helper_unavailable" } };
    }
    const reading = await options
      .readFocusedSelection()
      .catch((): FocusedSelectionReading => ({ kind: "unavailable", reason: "helper_unavailable" }));
    const refusal = selectionWitnessRefusal(reading, selectedText);
    if (refusal || reading.kind !== "selection") {
      return { witness: null, replaceTarget: refusal ?? { available: false, reason: "no_selection" } };
    }
    return { witness: reading, replaceTarget: { available: true, appName: reading.appName } };
  };

  const dispatch = async (request: SelectedTextAiActionRequest, signal: AbortSignal): Promise<SelectedTextAiDispatchOutcome> => {
    const target = options.resolveTargetWindow();
    if (!target || target.isDestroyed()) {
      options.logger.warn("[selected-text-ai] no main window can show the request");
      return { kind: "refused" };
    }
    const { witness, replaceTarget } = await witnessSelection(request.selectedText);
    if (signal.aborted || target.isDestroyed()) return { kind: "refused" };
    return new Promise((resolve) => {
      let settled = false;
      let release: (() => void) | null = null;
      let stopWatchingWindow: () => void = () => undefined;
      // Once sent, the review dialog shows the request: ending without text is "none", not "refused".
      const finish = (result: string | null): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        stopWatchingWindow();
        release?.();
        resolve(result === null ? { kind: "none" } : { kind: "result", text: result });
      };
      const sendOutcome = (outcome: Omit<SelectedTextAiReplaceOutcome, "requestId">): void => {
        if (!target.isDestroyed()) {
          target.send(PlatformChannels.SelectedTextAiActionReplaceOutcome, { requestId: request.requestId, ...outcome });
        }
      };
      // The renderer's one answer. A result is handed to the Service only while the witnessed
      // selection is still the focused one in the same app.
      const answer = (result: string | null, replaceRefused = false): void => {
        if (settled) return;
        if (result === null) {
          if (replaceRefused) sendOutcome({ replaced: false, reason: "no_longer_current" });
          finish(null);
          return;
        }
        if (!witness || !options.readFocusedSelection) {
          sendOutcome({ replaced: false, reason: "cannot_confirm" });
          finish(null);
          return;
        }
        void options
          .readFocusedSelection({ pid: witness.pid, appName: witness.appName })
          .catch((): FocusedSelectionReading => ({ kind: "unavailable", reason: "helper_unavailable" }))
          .then((current) => {
            if (settled) return;
            if (sameFocusedSelection(witness, current)) {
              sendOutcome({ replaced: true, appName: witness.appName });
              finish(result);
              return;
            }
            const cannotConfirm = current.kind === "unavailable" && current.reason !== "no_selection";
            options.logger.info("[selected-text-ai] the reviewed selection is no longer current; nothing replaced", {
              reason: cannotConfirm ? "cannot_confirm" : "selection_changed",
            });
            sendOutcome({ replaced: false, reason: cannotConfirm ? "cannot_confirm" : "selection_changed", appName: witness.appName });
            finish(null);
          });
      };
      const onAbort = (): void => {
        if (!target.isDestroyed()) target.send(PlatformChannels.SelectedTextAiActionCancelled, request.requestId);
        finish(null);
      };
      // The action must still exist unchanged and the feature still be on when the answer arrives.
      const isCurrent = (): boolean => enabled && actions.some((action) => sameAction(action, request.action));
      release = router.register(request.requestId, target.webContentsId, answer, isCurrent);
      if (!release) {
        resolve({ kind: "refused" });
        return;
      }
      if (signal.aborted) {
        settled = true;
        release();
        resolve({ kind: "refused" });
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      stopWatchingWindow = target.onGone(() => finish(null));
      if (!options.backgroundAcceptance) target.reveal();
      target.send(PlatformChannels.SelectedTextAiActionRequested, { ...request, replaceTarget });
    });
  };

  const broker = createSelectedTextAiActionBroker({
    socketPath,
    uid: options.uid,
    enabled: () => enabled,
    actions: () => actions,
    dispatch,
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    logger: options.logger,
  });

  const updateServices = async (): Promise<void> => {
    if (options.platform !== "darwin") return;
    if (!options.isPackaged) {
      // The development executable belongs to the generic Electron bundle; a Service pointing at it
      // would start the wrong app, and a packaged Orvlet may own the installed workflows.
      return;
    }
    const key = JSON.stringify({ enabled, actions });
    if (key === installedKey) return;
    installedKey = key;
    await installSelectedTextAiServices({
      platform: options.platform,
      execPath: options.execPath,
      socketPath,
      actions,
      enabled,
      homeDir: options.homeDir,
      logger: {
        info: (message: unknown, details?: unknown) =>
          options.logger.info(String(message), details as Record<string, unknown> | undefined),
        warn: (message: unknown, details?: unknown) =>
          options.logger.warn(String(message), details as Record<string, unknown> | undefined),
      },
      ...(options.refreshServicesIndex ? { refreshServicesIndex: options.refreshServicesIndex } : {}),
    });
  };

  return {
    socketPath,
    async start() {
      if (started || options.platform !== "darwin") return;
      if (Buffer.byteLength(socketPath) > UNIX_SOCKET_PATH_MAX_BYTES) {
        throw new Error("The selected-text Service socket path is too long.");
      }
      await ensurePrivateSocketDirectory(dirname(socketPath), options.uid);
      await broker.start();
      started = true;
    },
    async applySettings(settings) {
      enabled = settings.sendToOrvletServices === true;
      const parsed = selectedTextAiActionsSchema.safeParse(settings.selectedTextAiActions ?? []);
      actions = parsed.success ? parsed.data : [];
      if (!parsed.success) options.logger.warn("[selected-text-ai] saved actions are invalid; none are offered");
      await updateServices();
    },
    complete(completion, senderWebContentsId) {
      return router.complete(senderWebContentsId, completion);
    },
    async dispose() {
      await broker.dispose();
    },
  };
}
