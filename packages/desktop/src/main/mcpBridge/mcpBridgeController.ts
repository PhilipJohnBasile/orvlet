import { join } from "node:path";
import { selectTaskMoveProjection } from "@orvlet/shared/task-workspace-move";
import { mcpBridgeTaskUpdateConfirmationSchema, type McpBridgeTaskUpdateConfirmation } from "@orvlet/shared/mcp-bridge";
import {
  clampVisualReplyHeight,
  findViewportHeightViolation,
  type HtmlPreviewRenderPayload,
  type VisualReplyAppearance,
} from "@orvlet/shared/visual-replies";
/* oxlint-disable eslint(max-lines) -- the bridge controller keeps validation, confirmation and relay dispatch together */
// "Use Orvlet from other apps" (specs/mcp-server-mode.md): the switch, the listener's lifecycle and
// what each bridge request does. Main only relays: windows answer from what they hold, and a new
// task is created by a window only after the user confirmed it here. Electron-free.
import {
  MCP_BRIDGE_CONFIRM_TIMEOUT_MS,
  MCP_BRIDGE_MAX_TASKS,
  MCP_BRIDGE_MAX_WORKSPACES,
  isMcpBridgeOrchestratorMethod,
  isMcpBridgeDeviceMethod,
  isMcpBridgePrCiMethod,
  isMcpBridgeThemeMethod,
  mcpBridgeConfigSchema,
  mcpBridgeError,
  mcpBridgeResultSchemas,
  type McpBridgeClientInfo,
  type McpBridgeConfig,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeState,
  type McpBridgeWindowOnlyMethod,
  type McpBridgeTask,
  type McpBridgeWorkspace,
} from "@orvlet/shared/mcp-bridge";
// Re-exported by the services credential module; the bridge waits on the user's card for this long.
import { SECRET_REQUEST_ANSWER_TIMEOUT_MS } from "@orvlet/shared/pasted-secrets";
import { describeIdeContextForSheet } from "@orvlet/shared/ide-context";
import { guardIdeContext } from "./mcpBridgeIdeContext.js";
import { readIdeTaskDiff } from "./mcpBridgeTaskDiff.js";
import { openGitViewThroughBridge } from "./mcpBridgeGitOpen.js";
import { handleProjectBridgeMethod, type McpBridgeProjectApproval } from "./mcpBridgeProjects.js";
import { handleIssueBridgeMethod, type McpBridgeIssueApproval } from "./mcpBridgeIssues.js";
import { handlePrCiBridgeMethod, type McpBridgePrCiApproval } from "./mcpBridgePrCi.js";
import { McpBridgeAttachmentStore } from "./mcpBridgeAttachments.js";
import {
  handleOrchestratorBridgeMethod,
  type McpBridgeAttachmentsConfirmation,
} from "./mcpBridgeOrchestrator.js";
import { handleDeviceBridgeMethod, type McpBridgeDeviceApproval } from "./mcpBridgeDevice.js";
import type { LocalDeviceBackend } from "../mobileDevices/localDeviceBackend.js";
import { handleThemeBridgeMethod, type McpBridgeThemeApproval } from "./mcpBridgeTheme.js";
import type { CustomThemeStore } from "@orvlet/services/theme/customThemeStore";
import {
  createMcpBridgeToken,
  ensurePrivateDir,
  removeMcpBridgeArtifacts,
  readMcpBridgeEnabled,
  removeStaleSocket,
  writeMcpBridgeEnabled,
  writeMcpBridgeFile,
  type McpBridgePaths,
} from "./mcpBridgeFiles.js";
import { McpBridgePendingLimit } from "./mcpBridgePendingLimit.js";
import type { McpBridgeRelay, McpBridgeWindowOutcome } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError, McpBridgeServer, type McpBridgeServerLogger } from "./mcpBridgeServer.js";

export interface McpBridgeStartConfirmation {
  client: McpBridgeClientInfo;
  /**
   * Replaces the "An app that calls itself …" wording when the request did not come from an MCP
   * client (a Shortcuts action, specs/shortcuts-and-spotlight.md).
   */
  requesterLabel?: string;
  projectName: string;
  workspace: string;
  mode: "ask" | "plan";
  prompt: string;
  /** What the start includes from an IDE companion, in one sentence (specs/ide-companion.md). */
  contextNote?: string;
  externalAgent?: McpBridgeParams<"tasks.start">["externalAgent"];
  delegation?: McpBridgeParams<"tasks.start">["delegation"];
  /** `orvlet thread start`: the requested model, if any. */
  provider?: string;
  model?: string;
  /** `orvlet thread start --worktree`: the new task runs in a managed worktree. */
  worktree?: boolean;
  /** True when the start attaches a JSON Schema for structured turn output (specs/typed-turn-outputs.md). */
  hasOutputSchema?: boolean;
}

/** What the "send a message?" sheet shows (`orvlet send`, specs/headless-cli.md). */
export interface McpBridgeSendConfirmation {
  client: McpBridgeClientInfo;
  taskId: string;
  taskTitle: string;
  projectName: string;
  text: string;
  /** What the message includes from an IDE companion, in one sentence (specs/ide-companion.md). */
  contextNote?: string;
  /** True when the message attaches a JSON Schema for structured turn output (specs/typed-turn-outputs.md). */
  hasOutputSchema?: boolean;
}

/** What the "stop / update this task?" sheet shows (row 3176, `tasks.interrupt` / `tasks.update`). */
export interface McpBridgeTaskControlConfirmation {
  client: McpBridgeClientInfo;
  taskTitle: string;
  projectName: string;
  action: "interrupt" | "update" | "config" | "queue" | "move";
  destinationWorkspace?: string;
  sourceWorkspace?: string;
  /** What the update would change; absent for an interrupt. */
  update?: McpBridgeTaskUpdateConfirmation;
  /** What a config change would set (row 3176); present only for action "config". */
  config?: { model?: { providerId: string; modelId: string; reasoningLevel?: string }; mode?: string };
  /** Queue change details (row 3176 drain + WS-2A edit/reorder/promote_to_steer); present only for action "queue". */
  queue?:
    | { mode: "send" | "discard" }
    | { action: "edit"; queueItemId: string; text: string }
    | { action: "reorder"; queueItemId: string; beforeQueueItemId: string | null }
    | { action: "promote_to_steer"; queueItemId: string };
}

export interface McpBridgeControllerDeps {
  /** `{home}/.orvlet/v2/mcp-bridge.json`. */
  storePath: string;
  paths: McpBridgePaths;
  relay: McpBridgeRelay;
  hostInfo(): { name: string; version: string };
  logger: McpBridgeServerLogger;
  /** Shows the "start a task?" sheet on that window; resolves true only for Start Task. */
  confirmStart(windowId: number, request: McpBridgeStartConfirmation, signal: AbortSignal): Promise<boolean>;
  /** Shows the "send a message?" sheet on that window; resolves true only for Send. Absent: `tasks.send` is unavailable. */
  confirmSend?(windowId: number, request: McpBridgeSendConfirmation, signal: AbortSignal): Promise<boolean>;
  /** Shows the "send attachments?" sheet on that window (WS-2A); resolves true only for Send Attachments. */
  confirmAttachments?(windowId: number, request: McpBridgeAttachmentsConfirmation, signal: AbortSignal): Promise<boolean>;
  /** Shows the sheet for a project change an agent asked for (specs/project-theme-cli.md); resolves true only for the first button. */
  confirmProject?(windowId: number, request: McpBridgeProjectApproval, signal: AbortSignal): Promise<boolean>;
  /** Shows the sheet for an external issue write or thread-issue link change (specs/unified-issues-hub.md). */
  confirmIssue?(windowId: number, request: McpBridgeIssueApproval, signal: AbortSignal): Promise<boolean>;
  /** Shows the "stop / update this task?" sheet (row 3176); resolves true only for the first button. Absent: the control methods are refused. */
  confirmTaskControl?(windowId: number, request: McpBridgeTaskControlConfirmation, signal: AbortSignal): Promise<boolean>;
  /** Shows the approval sheet for mutating PR, review, CI rerun, merge/stack-merge, and watch calls (specs/agent-pr-ci-mcp-tools.md). */
  confirmPrCi?(windowId: number, request: McpBridgePrCiApproval, signal: AbortSignal): Promise<boolean>;
  /** WS-2F: local macOS device backend & confirmation sheet for device_open / device_close(shutdown). */
  confirmDevice?(windowId: number, request: McpBridgeDeviceApproval, signal: AbortSignal): Promise<boolean>;
  deviceBackend?: LocalDeviceBackend;
  /** Shows the approval sheet for agent live theme restyling (specs/themes.md, WS-2E). */
  confirmTheme?(windowId: number, request: McpBridgeThemeApproval, signal: AbortSignal): Promise<boolean>;
  /** Local published-theme registry store (`{userData}/themes/`). */
  themeStore?: CustomThemeStore;
  /** Opens a remote-control pairing session with these scopes (none: every permission); absent when remote control is not installed. */
  remotePairing?(scopes: readonly string[] | undefined): Promise<{ code: string; expiresAt: number; scopes: string[]; includesAccessManagement: boolean }>;
  /** WS-1C: renders an offscreen `html_preview` inside Main's isolated artifact sandbox. */
  previewHtml?(input: { html: string; width: number; appearance: VisualReplyAppearance }): Promise<HtmlPreviewRenderPayload>;
  /** The configuration snippet, or why there is none. */
  resolveSnippet(): Promise<{ snippet: string } | { error: string }>;
  onStateChanged(state: McpBridgeState): void;
  /** Focuses the window and opens the task, like a notification click (specs/ide-companion.md). */
  openTask?(windowId: number, taskId: string): void;
  focusWindow?(windowId: number): void; // after it opened a Git view (specs/git-cli-open.md)
  confirmTimeoutMs?: number;
  pid?: number;
}

export {
  MCP_BRIDGE_MAX_PENDING_STARTS,
  MCP_BRIDGE_MAX_PENDING_STARTS_PER_CONNECTION,
} from "./mcpBridgePendingLimit.js";

function fail(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

export class McpBridgeController {
  private enabled = false;
  private status: McpBridgeState["status"] = "off";
  private error: string | undefined;
  private snippet: { snippet: string } | { error: string } | undefined;
  private server: McpBridgeServer | null = null;
  private readonly confirmations = new Set<AbortController>();
  private readonly openedDevices = new Map<string, { platform: "ios" | "android"; deviceId: string; name: string }>();
  /** Start and send requests waiting for the user (including their lookup). */
  private readonly pending = new McpBridgePendingLimit();
  private readonly attachments: McpBridgeAttachmentStore;
  private transition: Promise<void> = Promise.resolve();

  constructor(private readonly deps: McpBridgeControllerDeps) {
    this.attachments = new McpBridgeAttachmentStore(join(deps.paths.dir, "attachments"));
  }

  async initialize(): Promise<void> {
    this.enabled = await readMcpBridgeEnabled(this.deps.storePath);
    if (this.enabled) await this.enqueue(() => this.startListener());
    else await removeMcpBridgeArtifacts(this.deps.paths);
  }

  getState(): McpBridgeState {
    const snippet = this.snippet;
    return {
      enabled: this.enabled,
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
      ...(this.enabled && snippet && "snippet" in snippet ? { snippet: snippet.snippet } : {}),
      ...(this.enabled && snippet && "error" in snippet ? { snippetError: snippet.error } : {}),
      ...(this.enabled ? { bridgeFilePath: this.deps.paths.bridgeFile } : {}),
    };
  }

  async configure(raw: unknown): Promise<McpBridgeState> {
    const config: McpBridgeConfig = mcpBridgeConfigSchema.parse(raw);
    await writeMcpBridgeEnabled(this.deps.storePath, config.enabled);
    this.enabled = config.enabled;
    await this.enqueue(() => (config.enabled ? this.startListener() : this.stopListener("Use Orvlet from other apps was turned off.")));
    return this.getState();
  }

  async shutdown(): Promise<void> {
    await this.enqueue(() => this.stopListener("Orvlet is quitting."));
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.transition.then(step, step);
    this.transition = next.catch(() => undefined);
    return next;
  }

  private publish(): void {
    this.deps.onStateChanged(this.getState());
  }

  private async startListener(): Promise<void> {
    if (this.server) return;
    this.status = "starting";
    this.error = undefined;
    this.publish();
    const { paths } = this.deps;
    try {
      await ensurePrivateDir(paths.dir);
      if (paths.socketDir !== paths.dir) await ensurePrivateDir(paths.socketDir);
      await removeStaleSocket(paths.socketPath);
      const token = createMcpBridgeToken();
      const server = new McpBridgeServer({
        socketPath: paths.socketPath,
        token,
        hostInfo: this.deps.hostInfo(),
        logger: this.deps.logger,
        handle: (method, params, client, signal, connectionId) => this.handle(method, params, client, signal, connectionId),
      });
      await server.start();
      this.server = server;
      await writeMcpBridgeFile(paths.bridgeFile, {
        socketPath: paths.socketPath,
        token,
        pid: this.deps.pid ?? process.pid,
      });
      this.snippet = await this.deps.resolveSnippet().catch(() => ({ error: "The Orvlet command could not be found." }));
      this.status = "listening";
      this.deps.logger.info("[mcp-bridge] listening", { socketInTmp: paths.socketDir !== paths.dir });
    } catch (error) {
      const server = this.server as McpBridgeServer | null;
      this.server = null;
      await server?.close().catch(() => undefined);
      await removeMcpBridgeArtifacts(paths);
      this.status = "error";
      this.error =
        error instanceof Error && error.message ? error.message.slice(0, 500) : "The bridge could not start.";
      this.deps.logger.warn("[mcp-bridge] could not start", this.error);
    }
    this.publish();
  }

  private async stopListener(reason: string): Promise<void> {
    for (const confirmation of this.confirmations) confirmation.abort();
    this.confirmations.clear();
    this.deps.relay.failAll(reason);
    const server = this.server;
    this.server = null;
    await server?.close();
    await this.attachments.cleanupPending();
    await removeMcpBridgeArtifacts(this.deps.paths);
    this.status = "off";
    this.error = undefined;
    this.publish();
  }

  /** Asks every window, front to back; failed windows are left out. */
  private async askAll(method: McpBridgeMethod, params: unknown, signal: AbortSignal) {
    const windows = this.deps.relay.windows();
    if (windows.length === 0) fail("unavailable", "No Orvlet window is open.");
    const outcomes = await Promise.all(
      windows.map(async (windowId) => ({ windowId, outcome: await this.deps.relay.ask(windowId, method, params, signal) })),
    );
    return outcomes;
  }

  /** The first window that answers without `not_found`. */
  private async askFirst(method: McpBridgeMethod | McpBridgeWindowOnlyMethod, params: unknown, signal: AbortSignal, notFound: string) {
    const windows = this.deps.relay.windows();
    if (windows.length === 0) fail("unavailable", "No Orvlet window is open.");
    let firstError: McpBridgeWindowOutcome | null = null;
    for (const windowId of windows) {
      const outcome = await this.deps.relay.ask(windowId, method, params, signal);
      if (outcome.ok) return outcome.result;
      if (outcome.error.code !== "not_found" && !firstError) firstError = outcome;
    }
    if (firstError && !firstError.ok) throw new McpBridgeRequestError(firstError.error);
    fail("not_found", notFound);
  }

  private async workspaces(signal: AbortSignal): Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>> {
    const merged: Array<{ windowId: number; workspace: McpBridgeWorkspace }> = [];
    const seen = new Set<string>();
    for (const { windowId, outcome } of await this.askAll("workspaces.list", {}, signal)) {
      if (!outcome.ok) continue;
      const parsed = mcpBridgeResultSchemas["workspaces.list"].safeParse(outcome.result);
      if (!parsed.success) continue;
      for (const workspace of parsed.data.workspaces) {
        if (seen.has(workspace.workspace)) continue;
        seen.add(workspace.workspace);
        merged.push({ windowId, workspace });
      }
    }
    return merged.slice(0, MCP_BRIDGE_MAX_WORKSPACES);
  }

  /**
   * In-process only (remote MCP endpoint, row 3061): window-only task controls the caller's grant mode and scope
   * already admitted. Never reachable from the socket, whose methods are validated against the external list.
   */
  async operate(method: "tasks.interrupt" | "tasks.update" | "automations.list" | "automations.manage", params: unknown, signal: AbortSignal): Promise<unknown> {
    return this.askFirst(method, params, signal, method.startsWith("automations") ? "Open this project in Orvlet first." : "No open Orvlet window has this task.");
  }

  /**
   * In-process only: `tasks.start` / `tasks.send` for a grant in full mode, whose user chose to skip the per-call
   * sheet. The task's own tool approvals are unchanged.
   */
  async handlePreApproved(
    method: "tasks.start" | "tasks.send",
    params: unknown,
    client: McpBridgeClientInfo,
    signal: AbortSignal,
    connectionId = 0,
  ): Promise<unknown> {
    return method === "tasks.start"
      ? await this.pending.run("start", connectionId, () => this.start(params as McpBridgeParams<"tasks.start">, client, signal, true))
      : await this.pending.run("send", connectionId, () => this.send(params as McpBridgeParams<"tasks.send">, client, signal, true));
  }

  /** Whether "Use Orvlet from other apps" is on (gates the remote MCP endpoint's tools, row 3060). */
  isEnabled(): boolean {
    return this.enabled;
  }

  async handle(
    method: McpBridgeMethod,
    params: unknown,
    client: McpBridgeClientInfo,
    signal: AbortSignal,
    connectionId = 0,
  ): Promise<unknown> {
    switch (method) {
      case "capabilities": {
        if (this.deps.relay.windows().length === 0) return { knowledgeSearch: false };
        const outcomes = await this.askAll("capabilities", {}, signal);
        return {
          knowledgeSearch: outcomes.some(
            ({ outcome }) => outcome.ok && mcpBridgeResultSchemas.capabilities.safeParse(outcome.result).data?.knowledgeSearch === true,
          ),
        };
      }
      case "workspaces.list":
        return { workspaces: (await this.workspaces(signal)).map((entry) => entry.workspace) };
      case "tasks.list": {
        const tasks: McpBridgeTask[] = [];
        const seen = new Set<string>();
        for (const { outcome } of await this.askAll("tasks.list", params, signal)) {
          if (!outcome.ok) continue;
          const parsed = mcpBridgeResultSchemas["tasks.list"].safeParse(outcome.result);
          if (!parsed.success) continue;
          for (const task of parsed.data.tasks) {
            if (seen.has(task.taskId)) continue;
            seen.add(task.taskId);
            tasks.push(task);
          }
        }
        return { tasks: tasks.slice(0, MCP_BRIDGE_MAX_TASKS) };
      }
      case "tasks.read": return this.askFirst("tasks.read", params, signal, "No open Orvlet window has this task.");
      // The read/unread receipt of a task (ledger row 1840): answered and changed by the window that holds the task.
      case "tasks.readReceipt":
        return this.askFirst("tasks.readReceipt", params, signal, "No open Orvlet window has this task.");
      case "tasks.setReadReceipt":
        return this.askFirst("tasks.setReadReceipt", params, signal, "No open Orvlet window has this task.");
      // Row 3176: listed tasks matching text, title, project or worktree branch; windows answer,
      // Main merges and collapses duplicates exactly like `tasks.list`.
      case "tasks.search": {
        const request = params as McpBridgeParams<"tasks.search">;
        const found: McpBridgeTask[] = [];
        const seen = new Set<string>();
        for (const { outcome } of await this.askAll("tasks.search", request, signal)) {
          if (!outcome.ok) continue;
          const parsed = mcpBridgeResultSchemas["tasks.search"].safeParse(outcome.result);
          if (!parsed.success) continue;
          for (const task of parsed.data.tasks) {
            if (seen.has(task.taskId) || found.length >= request.limit) continue;
            seen.add(task.taskId);
            found.push(task);
          }
        }
        return { tasks: found.slice(0, Math.min(request.limit, MCP_BRIDGE_MAX_TASKS)) };
      }
      // Row 3176: writes on a task the user confirms in Orvlet, like starts and sends.
      case "tasks.interrupt":
      case "tasks.update":
      case "tasks.move":
      case "tasks.setConfig":
        return await this.pending.run("control", connectionId, () =>
          this.control(
            method,
            params as McpBridgeParams<"tasks.interrupt"> & McpBridgeParams<"tasks.update"> & McpBridgeParams<"tasks.setConfig">,
            client,
            signal,
          ),
        );
      // Row 3176: the composer queue. Listing is a read and goes straight to the task's window;
      // draining sends or discards queued messages, so it confirms like the other writes.
      case "tasks.queue": {
        if ((params as McpBridgeParams<"tasks.queue">).action === "list") {
          return await this.askFirst("tasks.queue", params, signal, "No open Orvlet window has this task.");
        }
        return await this.pending.run("control", connectionId, () =>
          this.control(
            "tasks.queue",
            params as McpBridgeParams<"tasks.interrupt"> &
              McpBridgeParams<"tasks.update"> &
              McpBridgeParams<"tasks.setConfig"> &
              McpBridgeParams<"tasks.queue">,
            client,
            signal,
          ),
        );
      }
      case "tasks.diff": return readIdeTaskDiff(params as McpBridgeParams<"tasks.diff">, signal, this.askFirst.bind(this));
      case "worktrees.create":
        return await this.askFirst("worktrees.create", params, signal, "Open this project in Orvlet first.");
      case "models.list":
        return await this.askFirst("models.list", params, signal, "No models are available.");
      case "usage.read":
        return await this.askFirst("usage.read", params, signal, "No open Orvlet window has this task.");
      case "knowledge.search":
        return await this.askFirst("knowledge.search", params, signal, "Knowledge search is not available in this Orvlet.");
      case "tasks.start":
        return await this.pending.run("start", connectionId, () =>
          this.start(params as McpBridgeParams<"tasks.start">, client, signal),
        );
      case "tasks.send":
        return await this.pending.run("send", connectionId, () =>
          this.send(params as McpBridgeParams<"tasks.send">, client, signal),
        );
      case "tasks.open":
        return await this.openTask(params as McpBridgeParams<"tasks.open">, signal);
      case "context.publish": {
        const request = params as McpBridgeParams<"context.publish">;
        await guardIdeContext(request.workspace, request.context);
        return await this.deliverContext("context.publish", request, signal);
      }
      case "context.clear":
        return await this.deliverContext("context.clear", params, signal);
      case "git.open": // specs/git-cli-open.md
        return await openGitViewThroughBridge({ relay: this.deps.relay, workspaces: (abort) => this.workspaces(abort),
          focusWindow: (id) => this.deps.focusWindow?.(id), log: (message) => this.deps.logger.info(message) }, params as McpBridgeParams<"git.open">, signal);
      // `request_secret` (row 3127, specs/agent-secret-requests.md): ask the window that owns the project.
      // The card shows a private input and stores the answer through that window's own Host service;
      // only a reference, a path or a plain note travels back. Main never sees the value.
      case "secrets.request": {
        const request = params as McpBridgeParams<"secrets.request">;
        const target = (await this.workspaces(signal)).find((entry) => entry.workspace.workspace === request.workspace);
        if (!target) fail("not_found", "Open this project in Orvlet first. Orvlet does not open folders for other apps.");
        // The card waits for the user (their own 10-minute limit); the relay outlives it so the answer
        // arrives as a note instead of "Orvlet did not answer".
        const outcome = await this.deps.relay.ask(
          target.windowId,
          "secrets.request",
          params,
          signal,
          undefined,
          undefined,
          SECRET_REQUEST_ANSWER_TIMEOUT_MS + 15_000,
        );
        if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
        return outcome.result;
      }
      // Project registry, theme and open (specs/project-theme-cli.md): the window owns the tabs and settings.
      case "projects.add": case "projects.create": case "projects.clone": case "projects.rename": case "projects.remove":
      case "projects.open": case "theme.read": case "theme.set": case "theme.clear":
      case "taskFolders.list": case "taskFolders.create": case "taskFolders.attach": case "taskFolders.restore": case "taskFolders.rewind":
        return await handleProjectBridgeMethod(this.projectDeps(), method, params, client, signal);
      case "issues.list": case "issues.read": case "issues.create": case "issues.comment":
      case "issues.setState": case "issues.link": case "issues.unlink": case "issues.listThread":
        return await handleIssueBridgeMethod(
          {
            relay: this.deps.relay,
            workspaces: (abort) => this.workspaces(abort),
            ...(this.deps.confirmIssue ? { confirmIssue: this.deps.confirmIssue } : {}),
            log: (message) => this.deps.logger.info(message),
          },
          method,
          params,
          client,
          signal,
        );
      // Row 3063: the user's own CLI opens a pairing session with chosen scopes; the code is shown in Settings too.
      case "remote.pair": {
        if (!this.deps.remotePairing) throw new McpBridgeRequestError(mcpBridgeError("unavailable", "Remote control is not available."));
        try {
          return await this.deps.remotePairing((params as McpBridgeParams<"remote.pair">).scopes);
        } catch (error) {
          throw new McpBridgeRequestError(mcpBridgeError("refused", error instanceof Error ? error.message : "Pairing could not start."));
        }
      }
      // WS-1C (specs/visual-replies.md): two-stage visual reply preview and render over the MCP bridge.
      case "visualReply.preview": {
        const request = params as McpBridgeParams<"visualReply.preview">;
        const violation = findViewportHeightViolation(request.html);
        if (violation) fail("invalid_request", violation.message);
        if (!this.deps.previewHtml) {
          fail("unavailable", "HTML preview is not available in this Orvlet.");
        }
        try {
          const preview = await this.deps.previewHtml({
            html: request.html,
            width: request.width,
            appearance: request.appearance,
          });
          return { ...preview, missingImages: [] };
        } catch (error) {
          fail("unavailable", error instanceof Error ? error.message : "HTML preview failed.");
        }
      }
      case "visualReply.render": {
        const request = params as McpBridgeParams<"visualReply.render">;
        const violation = findViewportHeightViolation(request.html);
        if (violation) fail("invalid_request", violation.message);
        return {
          status: "published" as const,
          title: request.title.trim(),
          html: request.html,
          bytes: Buffer.byteLength(request.html, "utf8"),
          embeddedImages: 0,
          skippedImages: [],
          missingImages: [],
          ...(request.height !== undefined ? { height: clampVisualReplyHeight(request.height) } : {}),
          placement: request.placement ?? "inline",
        };
      }
      default: {
        if (isMcpBridgeOrchestratorMethod(method)) {
          return await handleOrchestratorBridgeMethod(
            {
              relay: this.deps.relay,
              pending: this.pending,
              attachments: this.attachments,
              askAll: (m, p, abort) => this.askAll(m, p, abort),
              confirmOnce: (ask, abort, refusals) => this.confirmOnce(ask, abort, refusals),
              ...(this.deps.confirmAttachments ? { confirmAttachments: this.deps.confirmAttachments } : {}),
              log: (message, details) => this.deps.logger.info(message, details),
            },
            method,
            params,
            client,
            signal,
            connectionId,
          );
        }
        if (isMcpBridgePrCiMethod(method)) {
          return await handlePrCiBridgeMethod(
            {
              relay: this.deps.relay,
              pending: this.pending,
              workspaces: (abort) => this.workspaces(abort),
              findTask: (taskId, abort) => this.findTask(taskId, abort),
              confirmOnce: (ask, abort, refusals) => this.confirmOnce(ask, abort, refusals),
              ...(this.deps.confirmPrCi ? { confirmPrCi: this.deps.confirmPrCi } : {}),
              log: (message, details) => this.deps.logger.info(message, details),
            },
            method,
            params,
            client,
            signal,
            connectionId,
          );
        }
        if (isMcpBridgeDeviceMethod(method)) {
          if (!this.deps.deviceBackend) fail("unavailable", "Local Device Panel MCP tools are not available in this Orvlet.");
          return await handleDeviceBridgeMethod({ relay: this.deps.relay, workspaces: (abort) => this.workspaces(abort), backend: this.deps.deviceBackend, ...(this.deps.confirmDevice ? { confirmDevice: this.deps.confirmDevice } : {}), log: (message) => this.deps.logger.info(message), openedDevices: this.openedDevices }, method, params, client, signal);
        }
        if (isMcpBridgeThemeMethod(method)) {
          return await handleThemeBridgeMethod(
            {
              relay: this.deps.relay,
              ...(this.deps.themeStore ? { themeStore: this.deps.themeStore } : {}),
              findTask: (taskId, abort) => this.findTask(taskId, abort),
              confirmOnce: (ask, abort, refusals) => this.confirmOnce(ask, abort, refusals),
              ...(this.deps.confirmTheme ? { confirmTheme: this.deps.confirmTheme } : {}),
              log: (message, details) => this.deps.logger.info(message, details),
            },
            method,
            params,
            client,
            signal,
          );
        }
        fail("invalid_request", "Unknown method.");
      }
    }
  }

  private projectDeps() {
    return { relay: this.deps.relay, workspaces: (abort: AbortSignal) => this.workspaces(abort),
      ...(this.deps.confirmProject ? { confirmProject: this.deps.confirmProject } : {}),
      focusWindow: (id: number) => this.deps.focusWindow?.(id), log: (message: string) => this.deps.logger.info(message) };
  }

  /** IDE context goes to every window; a window without the project answers `not_found`. */
  private async deliverContext(method: "context.publish" | "context.clear", params: unknown, signal: AbortSignal) {
    const outcomes = await this.askAll(method, params, signal);
    if (method === "context.clear") {
      return {
        cleared: outcomes.some(
          ({ outcome }) => outcome.ok && mcpBridgeResultSchemas["context.clear"].safeParse(outcome.result).data?.cleared === true,
        ),
      };
    }
    if (outcomes.some(({ outcome }) => outcome.ok)) return { delivered: true };
    const failure = outcomes.find(({ outcome }) => !outcome.ok && outcome.error.code !== "not_found")?.outcome;
    if (failure && !failure.ok) throw new McpBridgeRequestError(failure.error);
    fail("not_found", "Open this folder as a project in Orvlet first.");
  }

  /** The window that lists the task opens it (specs/ide-companion.md, "Commands"). */
  private async openTask(params: McpBridgeParams<"tasks.open">, signal: AbortSignal) {
    const openTask = this.deps.openTask;
    if (!openTask) fail("unavailable", "This Orvlet cannot open tasks for other apps.");
    const target = await this.findTask(params.taskId, signal);
    if (!target) fail("not_found", "No open Orvlet window has this task.");
    openTask(target.windowId, params.taskId);
    this.deps.logger.info("[mcp-bridge] task opened");
    return { opened: true };
  }

  /**
   * Shows one confirmation and waits for it: the user's answer, the time limit, the request being
   * cancelled or the listener stopping. Throws `refused` / `unavailable` unless it was confirmed.
   */
  private async confirmOnce(
    ask: (signal: AbortSignal) => Promise<boolean>,
    signal: AbortSignal,
    refusals: { declined: string; unanswered: string },
  ): Promise<void> {
    const confirmation = new AbortController();
    const timer = setTimeout(() => confirmation.abort(), this.deps.confirmTimeoutMs ?? MCP_BRIDGE_CONFIRM_TIMEOUT_MS);
    const onAbort = () => confirmation.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    this.confirmations.add(confirmation);
    let confirmed = false;
    try {
      confirmed = await ask(confirmation.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      this.confirmations.delete(confirmation);
    }
    if (signal.aborted) fail("unavailable", "The request was cancelled.");
    if (!confirmed) fail("refused", confirmation.signal.aborted ? refusals.unanswered : refusals.declined);
  }

  private async start(params: McpBridgeParams<"tasks.start">, client: McpBridgeClientInfo, signal: AbortSignal, preApproved = false) {
    const target = (await this.workspaces(signal)).find((entry) => entry.workspace.workspace === params.workspace);
    if (!target) fail("not_found", "Open this project in Orvlet first. Orvlet does not open folders for other apps.");
    if (params.delegation) {
      const parent = await this.findTask(params.delegation.parentTaskId, signal);
      if (!parent || parent.windowId !== target.windowId || parent.task.workspace !== params.workspace) fail("not_found", "The parent task is not in the requested workspace.");
    }
    // Context from an IDE belongs to a folder on this Mac: never a remote project (specs/ide-companion.md).
    if (params.context && target.workspace.remote) fail("not_found", "Open this folder as a project in Orvlet first.");
    const context = params.context ? await guardIdeContext(params.workspace, params.context) : undefined;
    if (!preApproved) await this.confirmOnce(
      (confirmationSignal) =>
        this.deps.confirmStart(
          target.windowId,
          {
            client,
            projectName: target.workspace.name,
            workspace: params.workspace,
            mode: params.mode,
            prompt: params.prompt,
            ...(params.externalAgent ? { externalAgent: params.externalAgent } : {}),
            ...(params.delegation ? { delegation: params.delegation } : {}),
            ...(params.provider ? { provider: params.provider } : {}),
            ...(params.model ? { model: params.model } : {}),
            ...(params.worktree ? { worktree: true } : {}),
            ...(params.outputSchema ? { hasOutputSchema: true } : {}),
            ...(context ? { contextNote: describeIdeContextForSheet(context) } : {}),
          },
          confirmationSignal,
        ),
      signal,
      {
        unanswered: "Nobody confirmed the task in Orvlet. Nothing was started.",
        declined: "The user did not start the task in Orvlet. Nothing was started.",
      },
    );
    this.deps.logger.info("[mcp-bridge] start confirmed", { mode: params.mode });
    const outcome = await this.deps.relay.ask(target.windowId, "tasks.start", params, signal);
    if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
    return outcome.result;
  }

  /** The window that lists the task, with its title and project for the sheet. */
  private async findTask(taskId: string, signal: AbortSignal, moveDestination?: string): Promise<{ windowId: number; task: McpBridgeTask; recoveryIdentity?: { createdAt: number } } | undefined> {
    const found: Array<{ windowId: number; task: McpBridgeTask }> = [];
    for (const { windowId, outcome } of await this.askAll("tasks.list", {}, signal)) {
      if (!outcome.ok) continue;
      const parsed = mcpBridgeResultSchemas["tasks.list"].safeParse(outcome.result);
      for (const task of parsed.success ? parsed.data.tasks.filter((candidate) => candidate.taskId === taskId) : []) {
        if (moveDestination === undefined) return { windowId, task };
        found.push({ windowId, task });
      }
    }
    if (!found.length) return undefined;
    try {
      const selected = selectTaskMoveProjection(found.map(item => item.task), taskId, moveDestination!);
      return { ...found.find(item => item.task.workspace === selected.sourceWorkspace)!, ...(selected.recoveryIdentity ? { recoveryIdentity: selected.recoveryIdentity } : {}) };
    } catch (error) { return fail("refused", error instanceof Error ? error.message : "The task id is ambiguous."); }
  }

  private async send(params: McpBridgeParams<"tasks.send">, client: McpBridgeClientInfo, signal: AbortSignal, preApproved = false) {
    const confirmSend = this.deps.confirmSend;
    if (!confirmSend && !preApproved) fail("unavailable", "This Orvlet cannot receive messages for tasks.");
    const target = await this.findTask(params.taskId, signal);
    if (!target) fail("not_found", "No open Orvlet window has this task.");
    // Context from an IDE must come from the task's own local folder (specs/ide-companion.md).
    let context: McpBridgeParams<"tasks.send">["context"];
    if (params.context) {
      if (target.task.remote) fail("not_found", "This task is not in a folder on this Mac.");
      context = await guardIdeContext(target.task.workspace, params.context);
    }
    if (!preApproved && confirmSend) await this.confirmOnce(
      (confirmationSignal) =>
        confirmSend(
          target.windowId,
          {
            client,
            taskId: params.taskId,
            taskTitle: target.task.title,
            projectName: target.task.project,
            text: params.text,
            ...(params.outputSchema ? { hasOutputSchema: true } : {}),
            ...(context ? { contextNote: describeIdeContextForSheet(context) } : {}),
          },
          confirmationSignal,
        ),
      signal,
      {
        unanswered: "Nobody confirmed the message in Orvlet. Nothing was sent.",
        declined: "The user did not send the message in Orvlet. Nothing was sent.",
      },
    );
    this.deps.logger.info("[mcp-bridge] message confirmed");
    const outcome = await this.deps.relay.ask(target.windowId, "tasks.send", params, signal);
    if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
    return outcome.result;
  }

  /**
   * `tasks.interrupt` / `tasks.update` (row 3176, specs/mcp-server-mode.md "Controlling a task
   * from another app"): find the task's window, show one sheet, and — only after the user's
   * answer — let that window run its own Stop or task-menu operation.
   */
  private async control(
    method: "tasks.interrupt" | "tasks.update" | "tasks.setConfig" | "tasks.queue" | "tasks.move",
    params: McpBridgeParams<"tasks.interrupt"> & McpBridgeParams<"tasks.update"> & McpBridgeParams<"tasks.setConfig">,
    client: McpBridgeClientInfo,
    signal: AbortSignal,
  ): Promise<unknown> {
    const confirmTaskControl = this.deps.confirmTaskControl;
    if (!confirmTaskControl) fail("unavailable", "This Orvlet cannot control tasks for other apps.");
    const target = await this.findTask(params.taskId, signal, method === "tasks.move" ? (params as unknown as McpBridgeParams<"tasks.move">).workspace : undefined);
    if (!target) fail("not_found", "No open Orvlet window has this task.");
    await this.confirmOnce(
      (confirmationSignal) =>
        confirmTaskControl(
          target.windowId,
          {
            client,
            taskTitle: target.task.title,
            projectName: target.task.project,
            action:
              method === "tasks.move" ? "move" : method === "tasks.interrupt"
                ? "interrupt"
                : method === "tasks.update"
                  ? "update"
                  : method === "tasks.setConfig"
                    ? "config"
                    : "queue",
            ...(method === "tasks.move" ? { sourceWorkspace: target.task.workspace, destinationWorkspace: (params as unknown as McpBridgeParams<"tasks.move">).workspace } : {}),
            ...(method === "tasks.update"
              ? {
                  update: mcpBridgeTaskUpdateConfirmationSchema.parse({
                    ...(params.title !== undefined ? { title: params.title } : {}),
                    ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
                    ...(params.archived !== undefined ? { archived: params.archived } : {}),
                    ...(params.tags !== undefined ? { tags: params.tags } : {}),
                  }),
                }
              : {}),
            ...(method === "tasks.setConfig"
              ? {
                  config: {
                    ...(params.model !== undefined ? { model: params.model } : {}),
                    ...(params.mode !== undefined ? { mode: params.mode } : {}),
                  },
                }
              : {}),
            // The socket validated these params as tasks.queue already; drain keeps `{ mode }` verbatim,
            // while WS-2A per-item actions carry their exact edit/reorder/promote_to_steer target.
            ...(method === "tasks.queue"
              ? {
                  queue: (() => {
                    const q = params as unknown as McpBridgeParams<"tasks.queue">;
                    if (q.action === "edit") return { action: "edit" as const, queueItemId: q.queueItemId!, text: q.text! };
                    if (q.action === "reorder") return { action: "reorder" as const, queueItemId: q.queueItemId!, beforeQueueItemId: q.beforeQueueItemId ?? null };
                    if (q.action === "promote_to_steer") return { action: "promote_to_steer" as const, queueItemId: q.queueItemId! };
                    return { mode: q.mode ?? "send" };
                  })(),
                }
              : {}),
          },
          confirmationSignal,
        ),
      signal,
      {
        unanswered: "Nobody confirmed in Orvlet. Nothing was changed.",
        declined: "The user did not allow it in Orvlet. Nothing was changed.",
      },
    );
    this.deps.logger.info("[mcp-bridge] task control confirmed", { method });
    const admittedParams = method === "tasks.move" ? { ...params, sourceWorkspace: target.task.workspace, recoveryIdentity: target.recoveryIdentity } : params;
    const outcome = await this.deps.relay.ask(target.windowId, method, admittedParams, signal);
    if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
    return outcome.result;
  }
}
