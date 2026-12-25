/* eslint-disable max-lines -- The host side of one browser command (backend choice, approvals, attention lease, timeout and result correlation) is one unit; splitting it would separate the request from its settlement. */
import { randomUUID } from "node:crypto";
import { BROWSER_BACKEND_DISCOVERY_ID, isUserChromeBrowserId } from "@orvlet/shared/browser-use/user-chrome";
import { isEnvironmentTabsBrowserId } from "@orvlet/shared/browser-use/environment-tabs";
import { HostResponseTypes } from "@orvlet/shared/channels";
import type { BrowserAttentionLease } from "@orvlet/shared/browser-use/attention-supervision";
import type { BrowserBackendDescriptor } from "@orvlet/shared/browser-use/backend";
import type { BrowserClientMode } from "@orvlet/shared/browser-use/command-metadata";
import type { BrowserCommand } from "@orvlet/shared/browser-use/commands";
import type { BrowserCommandResult, BrowserRecordingArtifact } from "@orvlet/shared/browser-use/result";
import { UserChromeExtensionScope } from "./userChromeExtensionScope.js";
import { mayHaveSideEffects, readDiscoveredBackends } from "./browserControlBridgePolicy.js";

/**
 * host↔main browser bridge. The host sends commands over parentPort to main (WebContentsView+CDP) to execute,
 * and correlates results by requestId in a pending-request map.
 *
 * Designed to be injected, with no hard dependency on postMessage, making it easy to test with a fake parentPort.
 */

interface BrowserExecuteRequestMessage {
  type: typeof HostResponseTypes.BrowserExecuteRequest;
  requestId: string;
  browserId: string;
  browserGeneration: number;
  browserTaskScope?: { tabIds: string[]; activeTabId?: string };
  sessionId: string;
  turnId?: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  clientMode: BrowserClientMode;
  sessionContext: "live" | "cached";
  command: BrowserCommand;
  /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
  accountActionApproval?: { challengeId: string };
  /**
   * The validated attention lease of an enrolled supervised session (specs/browser-use.md,
   * "Attention supervision (row 1531)"); Main rechecks it at actuation.
   */
  attentionLease?: BrowserAttentionLease;
}

interface BrowserExecuteResultMessage {
  requestId: string;
  result: BrowserCommandResult;
}

interface PendingEntry {
  resolve: (result: BrowserCommandResult) => void;
  timer: ReturnType<typeof setTimeout>;
  method: BrowserCommand["method"];
  startedAt: number;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  outputPath?: string;
  userChromeScope?: { key: string; sequence: number; command: BrowserCommand };
}

/**
 * Budget for host→main browser subcommands. External node_repl MCP tools default to 60s; here it is kept at 30s so that JS
 * completion, image unification, and structural error returns have time left, avoiding the two deadline layers competing at the same time.
 */
const DEFAULT_TIMEOUT_MS = 30_000;
/** Backend discovery is answered by Main at once; a slow answer only hides the user's Chrome. */
const DISCOVERY_TIMEOUT_MS = 3_000;
/**
 * The first environment tab on a fresh Mac downloads the pinned Chrome for Testing
 * (specs/environment-browser-tabs.md, row 3028), so commands on that backend get a generous budget.
 */
const ENVIRONMENT_TABS_TIMEOUT_MS = 600_000;


interface BrowserControlMainBridge {
  list(): Promise<BrowserBackendDescriptor[]>;
  execute(input: {
    requestId?: string;
    browserId?: string;
    browserGeneration?: number;
    sessionId: string;
    turnId?: string;
    workspaceKey?: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    clientMode?: BrowserClientMode;
    sessionContext?: "live" | "cached";
    command: BrowserCommand;
    accountActionApproval?: { challengeId: string };
    attentionLease?: BrowserAttentionLease;
  }): Promise<BrowserCommandResult>;
  /** Called when main returns a result to the host. */
  handleResult(message: BrowserExecuteResultMessage): Promise<void>;
  dispose(): void;
}

export function createBrowserControlMainBridge(deps: {
  postToMain: (message: BrowserExecuteRequestMessage) => void;
  timeoutMs?: number;
  materializeRecording?(input: {
    artifact: BrowserRecordingArtifact;
    localPath: string;
    outputPath: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
  }): Promise<BrowserRecordingArtifact>;
}): BrowserControlMainBridge {
  const pending = new Map<string, PendingEntry>();
  const userChromeScope = new UserChromeExtensionScope();
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const browserId = `iab:${randomUUID()}`;
  const browserGeneration = Date.now();
  const deletePendingIfCurrent = (requestId: string, entry: PendingEntry): boolean => {
    if (pending.get(requestId) !== entry) return false;
    pending.delete(requestId);
    return true;
  };
  const descriptor: BrowserBackendDescriptor = {
    id: browserId,
    generation: browserGeneration,
    type: "iab",
    name: "Orvlet In-app Browser",
    capabilities: {
      // Only the listed optional capabilities are advertised; tabs, cua, screenshot and dialog are
      // core API and cannot be hidden. viewport is a Playwright-like Tab core API. The browser
      // capability currently exposes only visibility; pageAssets and cdp are not exposed.
      browser: [
        {
          id: "visibility",
          description:
            "Query or toggle whether the in-app browser pane is visible to the user. Leave automation hidden in the background unless live viewing is requested or helpful, and call set(true) to show it.",
        },
      ],
      tab: [],
    },
    apiSupportOverrides: {
      "BrowserUser.claimTab": true,
      "Tabs.finalize": true,
      "Tab.markDeliverable": true,
      "Tab.markHandoff": true,
      "BrowserRecordingAPI.start": true,
      "BrowserRecordingAPI.status": true,
      "BrowserRecordingAPI.cancel": true,
    },
    metadata: {
      provider: "orvlet-desktop-iab",
    },
  };

  const bridge: BrowserControlMainBridge = {
    async list(): Promise<BrowserBackendDescriptor[]> {
      // Main adds the user's Chrome while it is connected (specs/browser-use.md, "Your Chrome").
      // Discovery failures leave only the in-app browser; they never hide it.
      const discovery = await bridge.execute({
        browserId: BROWSER_BACKEND_DISCOVERY_ID,
        sessionId: BROWSER_BACKEND_DISCOVERY_ID,
        command: { method: "list" },
      });
      const extra = discovery.ok ? readDiscoveredBackends(discovery.value) : [];
      if (discovery.ok) userChromeScope.retainBrowserIds(new Set(extra.map((backend) => backend.id)));
      return [descriptor, ...extra];
    },

    async execute({
      requestId: inputRequestId,
      browserId: requestedBrowserId,
      browserGeneration: requestedBrowserGeneration,
      sessionId,
      turnId,
      workspaceKey = sessionId,
      workspacePath = workspaceKey,
      workspaceIdentity,
      remoteSessionId,
      clientMode = "desktop-continuous",
      sessionContext = "live",
      command,
      accountActionApproval,
      attentionLease,
    }): Promise<BrowserCommandResult> {
      const externalBackend =
        requestedBrowserId === BROWSER_BACKEND_DISCOVERY_ID ||
        isUserChromeBrowserId(requestedBrowserId) ||
        isEnvironmentTabsBrowserId(requestedBrowserId);
      if (requestedBrowserId && requestedBrowserId !== browserId && !externalBackend) {
        return {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: `browser backend '${requestedBrowserId}' is no longer available`,
          },
          elapsedMs: 0,
        };
      }
      if (
        !externalBackend &&
        requestedBrowserGeneration !== undefined &&
        requestedBrowserGeneration !== browserGeneration
      ) {
        return {
          ok: false,
          error: {
            code: "backend_unavailable",
            message: `browser backend '${browserId}' generation ${requestedBrowserGeneration} is stale`,
          },
          elapsedMs: 0,
        };
      }
      const targetBrowserId =
        externalBackend && requestedBrowserId ? requestedBrowserId : browserId;
      const targetBrowserGeneration = externalBackend
        ? (requestedBrowserGeneration ?? 0)
        : browserGeneration;
      let taskScope: { tabIds: string[]; activeTabId?: string } | undefined;
      let localScope: { key: string; sequence: number; command: BrowserCommand } | undefined;
      if (isUserChromeBrowserId(targetBrowserId) && requestedBrowserId !== BROWSER_BACKEND_DISCOVERY_ID) {
        const scope = userChromeScope.begin({
          browserId: targetBrowserId,
          browserGeneration: targetBrowserGeneration,
          sessionId,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          command,
        });
        if ("error" in scope) return scope.error;
        taskScope = {
          tabIds: scope.tabIds,
          ...(scope.activeTabId ? { activeTabId: scope.activeTabId } : {}),
        };
        localScope = { key: scope.key, sequence: scope.sequence, command };
      }
      const requestId = inputRequestId ?? randomUUID();
      if (pending.has(requestId)) {
        // requestId is the correlation key for the result and its Promise. A duplicate
        // must not disturb the in-flight entry, so return the previous failure without
        // touching its timer or cleanup.
        return {
          ok: false,
          error: {
            code: "duplicate_request_id",
            message: `browser requestId '${requestId}' is already running`,
            sideEffect: "none",
          },
          elapsedMs: 0,
        };
      }
      const startedAt = Date.now();
      // Add a fixed 2-second transport budget to the requested wait so the timer covers
      // the wait itself plus transfer overhead; otherwise a waitForTimeout(>=30s) would
      // trip the host timer before normal completion and be misjudged as a timeout.
      const requestTimeoutMs =
        requestedBrowserId === BROWSER_BACKEND_DISCOVERY_ID
          ? DISCOVERY_TIMEOUT_MS
          : isEnvironmentTabsBrowserId(requestedBrowserId)
            ? ENVIRONMENT_TABS_TIMEOUT_MS
            : command.method === "playwrightWaitForTimeout"
            ? command.timeoutMs + 2_000
            : // The user has up to 30 s to answer Orvlet's masked prompt
              // (specs/browser-credential-fill-v153-row1376.md); Main settles before this.
              command.method === "requestCredentialFill"
              ? 35_000
              : command.method === "playwright"
              ? ("timeoutMs" in command.action
                  ? (command.action.timeoutMs ?? timeoutMs)
                  : timeoutMs) + 2_000
              : timeoutMs;
      return await new Promise<BrowserCommandResult>((resolve) => {
        let entry: PendingEntry;
        const timer = setTimeout(() => {
          // Only settle the current entry: if a later request has reused this requestId,
          // leave its entry alone. The previous timer may then delete or cancel only its
          // own request.
          if (!deletePendingIfCurrent(requestId, entry)) return;
          // The host has stopped waiting, but the main/backend action may still run, and the
          // caller has already received a timeout. Send a reverse cancel in the same scope;
          // if the action has not been demonstrated, the contract must mark the outcome as
          // uncertain — a timeout must not claim there were no side effects.
          if (entry.userChromeScope) {
            userChromeScope.invalidate(entry.userChromeScope.key);
          }
          const cancelRequestId = randomUUID();
          try {
            deps.postToMain({
              type: HostResponseTypes.BrowserExecuteRequest,
              requestId: cancelRequestId,
              browserId: targetBrowserId,
              browserGeneration: targetBrowserGeneration,
              ...(taskScope ? { browserTaskScope: taskScope } : {}),
              sessionId,
              turnId,
              workspaceKey,
              workspacePath,
              workspaceIdentity,
              remoteSessionId,
              clientMode,
              sessionContext,
              command: { method: "cancelRequest", requestId },
            });
          } catch {
            // The original request has timed out; a failed cancel transport does not change
            // the timeout result returned below.
          }
          resolve({
            ok: false,
            error: {
              code: "timeout",
              message: `Browser command ${command.method} timed out after ${requestTimeoutMs} ms.`,
              sideEffect: mayHaveSideEffects(command) ? "uncertain" : "none",
            },
            elapsedMs: Date.now() - startedAt,
          });
        }, requestTimeoutMs);
        entry = {
          resolve,
          timer,
          method: command.method,
          startedAt,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          ...(command.method === "recordingStatus" && command.outputPath
            ? { outputPath: command.outputPath }
            : {}),
          ...(localScope ? { userChromeScope: localScope } : {}),
        };
        pending.set(requestId, entry);
        try {
          deps.postToMain({
            type: HostResponseTypes.BrowserExecuteRequest,
            requestId,
            browserId: targetBrowserId,
            browserGeneration: targetBrowserGeneration,
            ...(taskScope ? { browserTaskScope: taskScope } : {}),
            sessionId,
            turnId,
            workspaceKey,
            workspacePath,
            workspaceIdentity,
            remoteSessionId,
            clientMode,
            sessionContext,
            command,
            ...(accountActionApproval ? { accountActionApproval } : {}),
            ...(attentionLease ? { attentionLease } : {}),
          });
        } catch (error) {
          clearTimeout(timer);
          deletePendingIfCurrent(requestId, entry);
          if (entry.userChromeScope) {
            userChromeScope.abandon(entry.userChromeScope.key, entry.userChromeScope.sequence);
          }
          resolve({
            ok: false,
            error: {
              code: "backend_unavailable",
              message: error instanceof Error ? error.message : String(error),
            },
            elapsedMs: Date.now() - startedAt,
          });
        }
      });
    },

    async handleResult(message): Promise<void> {
      const entry = pending.get(message.requestId);
      if (!entry) {
        // Late result (already cleaned up after a timeout) — ignore.
        return;
      }
      clearTimeout(entry.timer);
      if (!deletePendingIfCurrent(message.requestId, entry)) return;
      if (entry.userChromeScope) {
        userChromeScope.complete(
          entry.userChromeScope.key,
          entry.userChromeScope.sequence,
          entry.userChromeScope.command,
          message.result,
        );
      }
      const artifact = message.result.recording?.artifact;
      if (
        message.result.ok &&
        message.result.recording?.status === "completed" &&
        artifact &&
        entry.outputPath
      ) {
        if (!deps.materializeRecording) {
          entry.resolve({
            ok: false,
            error: {
              code: "backend_unavailable",
              message: "browser recording artifact materialization is unavailable",
              sideEffect: "none",
            },
            elapsedMs: Date.now() - entry.startedAt,
          });
          return;
        }
        try {
          const materialized = await deps.materializeRecording({
            artifact,
            localPath: artifact.path,
            outputPath: entry.outputPath,
            workspacePath: entry.workspacePath,
            ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
            ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
          });
          entry.resolve({
            ...message.result,
            recording: { ...message.result.recording, artifact: materialized },
          });
        } catch (error) {
          entry.resolve({
            ok: false,
            error: {
              code: "execution_error",
              message: error instanceof Error ? error.message : String(error),
              sideEffect: "none",
            },
            elapsedMs: Date.now() - entry.startedAt,
          });
        }
        return;
      }
      if (message.result.recording?.status === "completed" && artifact && !entry.outputPath) {
        const { artifact: _mainTemporaryArtifact, ...recording } = message.result.recording;
        entry.resolve({
          ...message.result,
          recording,
        });
        return;
      }
      entry.resolve(message.result);
    },

    dispose(): void {
      for (const [requestId, entry] of pending) {
        if (!deletePendingIfCurrent(requestId, entry)) continue;
        clearTimeout(entry.timer);
        if (entry.userChromeScope) {
          userChromeScope.abandon(entry.userChromeScope.key, entry.userChromeScope.sequence);
        }
        // Clearing the map alone would leave every awaiting caller suspended forever.
        // Bridge shutdown must settle each promise, and the backend may or may not have
        // executed the command, so the outcome is uncertain.
        entry.resolve({
          ok: false,
          error: {
            code: "backend_unavailable",
            message: "browser bridge disposed while command was pending",
            sideEffect: "uncertain",
          },
          elapsedMs: Date.now() - entry.startedAt,
        });
      }
      userChromeScope.clear();
    },
  };
  return bridge;
}
