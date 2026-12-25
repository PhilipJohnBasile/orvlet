import { readFocusedSelectionWith } from "./computerUseFocusedSelection.js";
import { readFrontmostTargetWith, typeIntoFrontmostWith } from "./computerUseFrontmostTyping.js";
import {
  COMPUTER_USE_STOP_SHORTCUT_LABEL,
  computerUseAppRefusal,
  isComputerUseAppReadOnly,
  isComputerUseReadOnlyMethod,
  type ComputerUseCommand,
  type ComputerUseExecuteResult,
  type ComputerUseStatus,
} from "@orvlet/shared";
import { runTeachHighlight } from "./computerUseTeach.js";
import { ComputerUseHelperError, type ComputerUseHelperClient } from "./computerUseHelperClient.js";
import { createComputerUseObservationMethods } from "./computerUseObservationMethods.js";
import { createComputerUseTextRecognizer } from "./computerUseTextRecognition.js";
import { createComputerUseLivePreview } from "./computerUseLivePreview.js";
import { NON_APP_METHODS, timeoutFor } from "./computerUseCommandTimeouts.js";
import { isRiskierForResolvedApp } from "./computerUseResolvedRisk.js";
import { createHelperWindowHider, isForegroundInput } from "./computerUseWindowHider.js";

/**
 * Main-process owner of Computer Use (specs/computer-use.md): runs commands through the helper,
 * applies the app safety policy, drives the operation indicator and implements Stop.
 *
 * It holds no session state beyond the turn that is currently acting and the turns the user
 * stopped. Approvals are the agent runtime's job; the enable setting is the Host's.
 */

export type {
  ComputerUseActor,
  ComputerUseController,
  ComputerUseControllerOptions,
  ComputerUseExecuteRequest,
  ComputerUseIndicator,
} from "./computerUseControllerTypes.js";
import type {
  ComputerUseActor,
  ComputerUseController,
  ComputerUseControllerOptions,
  ComputerUseExecuteRequest,
} from "./computerUseControllerTypes.js";

export type { AppshotCaptureResult } from "./computerUseAppshotCapture.js";

/** Apps Computer Use never drives, whatever the approvals (bundle ids, lowercase). */
export const COMPUTER_USE_FORBIDDEN_BUNDLE_IDS: readonly string[] = [
  "com.apple.keychainaccess",
  "com.apple.securityagent",
  "com.apple.loginwindow",
  "com.apple.passwords",
  "com.apple.screentimeagent",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.bitwarden.desktop",
];

const MINIMUM_DARWIN_MAJOR = 23;

interface ResolvedApp {
  name: string;
  bundleId?: string;
  pid?: number;
  running: boolean;
}

function failure(code: string, message: string): ComputerUseExecuteResult {
  return { ok: false, error: { code, message } };
}

/** Maps a validated command to the helper's method and params. */
export function toHelperRequest(command: Exclude<ComputerUseCommand, { method: "cancelRequest" }>): {
  method: string;
  params: Record<string, unknown>;
} {
  if (command.method === "batch") {
    // The helper's wire form of a batch action is `{method, params}` (specs/computer-use.md,
    // "Batches"); the tool-facing command carries each action's fields flat.
    const { method, ...params } = command;
    return {
      method,
      params: {
        ...params,
        actions: command.actions.map((action) => {
          const { method: actionMethod, ...actionParams } = action;
          return { method: actionMethod, params: actionParams };
        }),
      },
    };
  }
  const { method, ...params } = command;
  return { method, params };
}

export function createComputerUseController(options: ComputerUseControllerOptions): ComputerUseController {
  let helper: ComputerUseHelperClient | null = null;
  let disposed = false;
  let screenLocked = options.initialScreenLocked ?? false;
  const isLocked = (): boolean => screenLocked || (options.isScreenLocked?.() ?? false);
  const lockedFailure = (): ComputerUseExecuteResult =>
    failure(
      "screen_locked",
      "The screen is locked. Computer Use is refused while the Mac is locked; unlock it and send a new request.",
    );
  let active: (ComputerUseActor & { appName: string; target: string; interrupt(): void }) | null = null;
  let inFlightRequestId: string | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const stoppedTurns = new Map<string, number>();
  // Foreground control hides the other apps and restores them when it ends (row 1885).
  const hider = createHelperWindowHider({ getHelper: () => getHelper(), hostPids: options.hostProcessIds, unhideWhenFinished: () => options.unhideAppsWhenFinished?.() ?? true, logger: options.logger });
  const forbiddenBundleIds = new Set([
    ...COMPUTER_USE_FORBIDDEN_BUNDLE_IDS,
    ...options.hostBundleIds.map((id) => id.toLowerCase()),
  ]);

  const unsupportedReason = (): ComputerUseStatus["unsupportedReason"] => {
    if (options.platform !== "darwin") return "platform";
    if (options.darwinMajorVersion < MINIMUM_DARWIN_MAJOR) return "os-version";
    if (!options.helperPath) return "helper-missing";
    return undefined;
  };

  const getHelper = (): ComputerUseHelperClient => {
    if (disposed) throw new ComputerUseHelperError("helper_unavailable", "Orvlet is quitting.");
    if (!helper) {
      if (!options.helperPath) throw new ComputerUseHelperError("helper_unavailable", "The Computer Use helper is not installed.");
      helper = options.createHelper(options.helperPath);
      helper.setDiagnosticRole?.("agent");
    }
    return helper;
  };

  const stopKey = (actor: ComputerUseActor): string => `${actor.hostKey}\u0000${actor.sessionId}\u0000${actor.turnId ?? ""}`;

  const isStopped = (actor: ComputerUseActor): boolean => {
    const stoppedAt = stoppedTurns.get(stopKey(actor));
    if (stoppedAt === undefined) return false;
    // A request without a turn id is held back for a short while only.
    if (!actor.turnId && Date.now() - stoppedAt > 30_000) {
      stoppedTurns.delete(stopKey(actor));
      return false;
    }
    return true;
  };

  const baseStatus = (): ComputerUseStatus => ({
    supported: unsupportedReason() === undefined,
    ...(unsupportedReason() ? { unsupportedReason: unsupportedReason() } : {}),
    accessibility: null,
    screenRecording: null,
    activeApp: active?.appName ?? null,
    stopShortcut: COMPUTER_USE_STOP_SHORTCUT_LABEL,
    ...(options.permissionOwnerPath ? { permissionOwnerPath: options.permissionOwnerPath } : {}),
  });

  const readStatus = async (): Promise<ComputerUseStatus> => {
    const status = baseStatus();
    if (!status.supported) return status;
    try {
      const permissions = (await getHelper().request("permissions", {}, { timeoutMs: 5_000 })) as {
        accessibility?: unknown;
        screenRecording?: unknown;
      };
      return {
        ...status,
        accessibility: permissions.accessibility === true,
        screenRecording: permissions.screenRecording === true,
      };
    } catch (error) {
      return { ...status, error: error instanceof Error ? error.message : String(error) };
    }
  };

  const publishStatus = (): void => {
    void readStatus().then(options.onStatusChanged, () => undefined);
  };

  // One capture process (specs/computer-use.md): every ScreenCaptureKit capture, including preview
  // refresh frames and Appshots, runs in the agent's helper. A second helper process capturing at
  // the same time makes window captures in both processes stall until their 10-second budget.
  const withCaptureHelper = async <T>(use: (client: ComputerUseHelperClient) => Promise<T>): Promise<T> => use(getHelper());

  const preview = createComputerUseLivePreview({
    getActive: () => active,
    isAgentRequestInFlight: () => inFlightRequestId !== null,
    isSupported: () => unsupportedReason() === undefined && !isLocked(),
    helperPath: options.helperPath,
    captureHelper: getHelper,
    createHelper: options.createHelper,
    ...(options.createPreviewHelper ? { createPreviewHelper: options.createPreviewHelper } : {}),
    ...(options.previewIntervalMs === undefined ? {} : { previewIntervalMs: options.previewIntervalMs }),
    ...(options.previewHelperIdleMs === undefined ? {} : { previewHelperIdleMs: options.previewHelperIdleMs }),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onPreviewFrame ? { onPreviewFrame: options.onPreviewFrame } : {}),
    ...(options.onPreviewState ? { onPreviewState: options.onPreviewState } : {}),
  });

  const markActive = (request: ComputerUseExecuteRequest, appName: string, target: string): void => {
    clearTimeout(hideTimer);
    const changed = active?.appName !== appName;
    active = {
      hostKey: request.hostKey,
      sessionId: request.sessionId,
      ...(request.turnId ? { turnId: request.turnId } : {}),
      ownerWindowId: request.ownerWindowId,
      ...(request.workspaceKey ? { workspaceKey: request.workspaceKey } : {}),
      appName,
      target,
      interrupt: request.interrupt,
    };
    options.indicator.show(appName);
    if (changed) publishStatus();
    preview.sync();
  };

  const scheduleHide = (): void => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      active = null;
      void hider.end("finished");
      options.indicator.hide();
      publishStatus();
      preview.sync();
    }, options.idleHideMs ?? 4_000);
  };

  const isForbidden = (app: ResolvedApp): boolean =>
    (app.pid !== undefined && options.hostProcessIds.includes(app.pid)) ||
    (app.bundleId !== undefined && forbiddenBundleIds.has(app.bundleId.toLowerCase()));

  const frontmostPolicy = {
    isOrvlet: (app: { pid?: number; bundleId?: string }) =>
      (app.pid !== undefined && options.hostProcessIds.includes(app.pid)) ||
      (app.bundleId !== undefined && options.hostBundleIds.some((id) => id.toLowerCase() === app.bundleId!.toLowerCase())),
    isForbidden: (app: { name: string; bundleId?: string; pid: number }) => isForbidden({ ...app, running: true }),
    logger: options.logger,
  };

  const run = async (request: ComputerUseExecuteRequest): Promise<ComputerUseExecuteResult> => {
    const { command } = request;
    if (command.method === "cancelRequest") {
      if (inFlightRequestId === command.requestId && helper) {
        await helper.terminate("cancelled", "The tool call was cancelled.");
      }
      return { ok: true, result: { cancelled: true } };
    }
    const reason = unsupportedReason();
    if (reason) {
      return failure(
        reason === "helper-missing" ? "helper_unavailable" : "not_supported",
        reason === "helper-missing"
          ? "The Computer Use helper is not installed in this build."
          : "Computer Use is not supported on this system.",
      );
    }
    if (isStopped(request)) {
      return failure(
        "stopped_by_user",
        "The user stopped Computer Use. Do not continue controlling apps; wait for the user's next message.",
      );
    }
    // Lock refusal: no helper is created and no helper request is dispatched while locked.
    if (isLocked()) return lockedFailure();
    const client = getHelper();

    if (command.method === "listApps") {
      const result = (await client.request("listApps", {}, { timeoutMs: timeoutFor(command) })) as {
        apps?: Array<{ pid?: number; bundleId?: string; name?: string }>;
      };
      const apps = (result.apps ?? []).filter(
        (app) => !isForbidden({ name: app.name ?? "", bundleId: app.bundleId, pid: app.pid, running: true }),
      );
      return { ok: true, result: { apps } };
    }

    if (NON_APP_METHODS.has(command.method) || !("app" in command)) {
      // Displays and the clipboard: no app to resolve, show or refuse.
      inFlightRequestId = request.requestId;
      try {
        const { method, params } = toHelperRequest(command);
        return { ok: true, result: await client.request(method, params, { timeoutMs: timeoutFor(command) }) };
      } finally {
        if (inFlightRequestId === request.requestId) inFlightRequestId = null;
      }
    }

    const resolved = (await client.request("resolveApp", { app: command.app }, { timeoutMs: 5_000 })) as ResolvedApp;
    if (isForbidden(resolved)) {
      return failure(
        "app_forbidden",
        `Computer Use is not allowed to control ${resolved.name} for safety reasons.`,
      );
    }
    // Read-only apps (row 900): refused from the resolved name and bundle id, so `pid:<n>` or
    // another name for the same app cannot bypass the runtime's named-app refusal.
    const readOnlyApps = request.readOnlyApps ?? [];
    if (
      !isComputerUseReadOnlyMethod(command.method) &&
      (isComputerUseAppReadOnly(resolved.name, readOnlyApps) ||
        (resolved.bundleId !== undefined && isComputerUseAppReadOnly(resolved.bundleId, readOnlyApps)))
    ) {
      return failure(
        "app_read_only",
        `${resolved.name} is in Settings > Computer Use > Read-only apps, so it can only be looked at: no input was sent.`,
      );
    }
    // Denied apps (row 1784) and the fixed tier of the app's category, judged again from the
    // resolved name and bundle id so another name for the same app cannot bypass them.
    for (const identity of [resolved.name, ...(resolved.bundleId !== undefined ? [resolved.bundleId] : [])]) {
      const refusal = computerUseAppRefusal({ ...command, app: identity }, request.deniedApps);
      if (refusal) return failure(refusal.code, refusal.message);
    }
    // Riskier for the resolved app than for the name the agent used: never asked for as such.
    if (isRiskierForResolvedApp(command, resolved)) {
      return failure(
        "invalid_request",
        `${resolved.name} is a terminal. Name it as "${resolved.name}" so the user is asked before typing or pasting into it.`,
      );
    }
    // The screen may have locked while resolving; never dispatch the action then.
    if (isLocked()) return lockedFailure();
    // Target the resolved process so a name cannot drift to another app between checks.
    const target = resolved.pid !== undefined ? `pid:${resolved.pid}` : command.app;
    inFlightRequestId = request.requestId;
    try {
      markActive(request, resolved.name, target);
      if (isForegroundInput(command)) await hider.begin(resolved.pid);
      // Teach mode: an outline drawn in Main; no input is sent.
      if (command.method === "highlight") return await runTeachHighlight(client, command, target, options.teachOverlay);
      const { method, params } = toHelperRequest(command);
      const result = await client.request(method, { ...params, app: target }, { timeoutMs: timeoutFor(command) });
      if (command.method === "screenshot" || command.method === "getAppState") {
        preview.emitAgentFrame(request, resolved.name, result);
      }
      return { ok: true, result };
    } finally {
      if (inFlightRequestId === request.requestId) inFlightRequestId = null;
      scheduleHide();
    }
  };

  const observationMethods = createComputerUseObservationMethods(options, unsupportedReason, preview.withHelper, preview.isHelperAlive, withCaptureHelper, isForbidden);
  // Its own helper instance, so a cold Vision load never holds or ends the screenshot helper.
  const textRecognizer = createComputerUseTextRecognizer({
    helperPath: options.helperPath,
    createHelper: options.createTextRecognitionHelper ?? options.createHelper,
    ...(options.textRecognitionTimeoutMs === undefined ? {} : { timeoutMs: options.textRecognitionTimeoutMs }),
    ...(options.textRecognitionHelperIdleMs === undefined ? {} : { idleMs: options.textRecognitionHelperIdleMs }),
  });

  return {
    async execute(request) {
      try {
        return await run(request);
      } catch (error) {
        if (error instanceof ComputerUseHelperError) {
          if (error.code === "stopped_by_user") {
            return failure(
              "stopped_by_user",
              "The user stopped Computer Use. Do not continue controlling apps; wait for the user's next message.",
            );
          }
          return failure(error.code, error.message);
        }
        options.logger.warn(`[computer-use] command failed: ${error instanceof Error ? error.message : String(error)}`);
        return failure("internal", "Computer Use failed unexpectedly.");
      }
    },

    getStatus: readStatus,

    setScreenLocked(locked) {
      if (!locked) {
        // Unlock restarts nothing: a cancelled action is never resumed automatically.
        screenLocked = false;
        return;
      }
      screenLocked = true;
      clearTimeout(hideTimer);
      void hider.end("locked");
      const wasActive = active !== null;
      active = null;
      options.indicator.hide();
      options.teachOverlay?.hide();
      preview.sync();
      preview.endHelper();
      if (wasActive || inFlightRequestId !== null) {
        options.logger.info("[computer-use] screen locked; cancelling the acting request");
      }
      void helper?.terminate("screen_locked", "The screen locked, so Computer Use was cancelled.");
      if (wasActive) publishStatus();
    },

    isScreenLocked: isLocked,

    async requestPermission(kind) {
      // Never prompt for a permission behind the lock screen.
      if (unsupportedReason() || isLocked()) return baseStatus();
      try {
        await getHelper().request("requestPermission", { kind }, { timeoutMs: 10_000 });
      } catch (error) {
        options.logger.warn(`[computer-use] permission request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const status = await readStatus();
      options.onStatusChanged(status);
      return status;
    },

    async stop() {
      const actor = active;
      clearTimeout(hideTimer);
      active = null;
      options.indicator.hide();
      options.teachOverlay?.hide();
      preview.sync();
      preview.endHelper();
      if (actor) {
        stoppedTurns.set(stopKey(actor), Date.now());
        actor.interrupt();
        options.logger.info("[computer-use] stopped by the user");
      }
      await hider.end("stopped");
      await helper?.terminate("stopped_by_user", "The user stopped Computer Use.");
      publishStatus();
    },

    ...observationMethods,

    async recognizeText(image) {
      if (unsupportedReason()) throw new Error("Text recognition is not available on this system.");
      return textRecognizer.recognizeText(image);
    },

    async frontmostAppForDictation() {
      if (unsupportedReason()) return null;
      return preview.withHelper((reader) => readFrontmostTargetWith(reader));
    },

    async readFocusedSelection(target) {
      if (unsupportedReason()) return { kind: "unavailable", reason: "helper_unavailable" };
      return preview.withHelper((reader) => readFocusedSelectionWith(reader, frontmostPolicy, target));
    },

    async typeIntoFrontmostApp(text, target) {
      if (unsupportedReason()) return { ok: false, code: "typing_failed" };
      return preview.withHelper((typist) => typeIntoFrontmostWith(typist, text, frontmostPolicy, target));
    },

    setPreviewWanted(ownerWindowId, wanted) {
      preview.setWanted(ownerWindowId, wanted);
    },

    getPreviewStateForWindow(ownerWindowId) {
      return preview.getStateForWindow(ownerWindowId);
    },

    async dispose() {
      clearTimeout(hideTimer);
      active = null;
      await hider.end("quit");
      disposed = true;
      preview.dispose();
      options.indicator.hide();
      await textRecognizer.dispose();
      if (helper && await helper.closeIdle() === "busy") {
        // Pending operations keep the existing immediate quit policy; idle EOF never falls back.
        await helper.terminate("helper_unavailable", "Orvlet is quitting.");
      }
      helper = null;
    },
  };
}
