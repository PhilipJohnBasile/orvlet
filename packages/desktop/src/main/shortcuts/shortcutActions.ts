// Shortcuts actions (specs/shortcuts-and-spotlight.md): what Main does with an
// `orvlet://shortcuts/...` link that the Shortcuts app (or Siri, through a shortcut) opened.
// "Ask Orvlet" uses the MCP bridge's window relay and its "start a task?" sheet: the user confirms
// in Orvlet, the task runs in Ask before changes (or Plan), and it is created by the window with the
// same createSession command the composer sends. Main owns no task state. Electron-free.
import {
  mcpBridgeResultSchemas,
  mcpBridgeShortcutMatchOriginResultSchema,
  mcpBridgeShortcutNewTaskResultSchema,
  type McpBridgeWorkspace,
} from "@orvlet/shared/mcp-bridge";
import { taskLinkTargetSchema, type ShortcutAction } from "@orvlet/shared/shortcuts-spotlight";
import type { McpBridgeStartConfirmation } from "../mcpBridge/mcpBridgeController.js";
import type { McpBridgeWindowOutcome } from "../mcpBridge/mcpBridgeRelay.js";

/** How the confirmation sheet names who asked. */
export const SHORTCUT_REQUESTER_LABEL = "A shortcut or link";
/** How long the confirmation sheet stays open before it counts as "Don't Start". */
export const SHORTCUT_CONFIRM_TIMEOUT_MS = 120_000;
/** How long a cold start may take before a window's relay host is ready. */
export const SHORTCUT_WINDOW_WAIT_MS = 20_000;
const TASK_LINK_DISCOVERY_TIMEOUT_MS = 5_000;

export interface ShortcutActionDeps {
  /** Main windows whose bridge host is ready, front to back. */
  windows(): number[];
  /** Makes sure a main window exists (cold start from a shortcut). */
  ensureWindow(): void;
  ask(
    windowId: number,
    method: "workspaces.list" | "tasks.list" | "tasks.open" | "tasks.start" | "shortcuts.matchOrigin" | "shortcuts.newTask",
    params: unknown,
    signal: AbortSignal,
    expiresAt?: number,
  ): Promise<McpBridgeWindowOutcome>;
  confirmStart(
    windowId: number,
    request: McpBridgeStartConfirmation,
    signal: AbortSignal,
  ): Promise<boolean>;
  openTask(taskId: string): void;
  focusWindow?(windowId: number): void;
  openSearch(query: string): void;
  openQuickEntry?(): boolean;
  /** Tells the user why an action did nothing (a sheet; never a network call). */
  notify(message: string): void;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  confirmTimeoutMs?: number;
  windowWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type ShortcutActionOutcome =
  | { status: "opened-task"; taskId: string }
  | { status: "prefilled"; workspace: string }
  | { status: "searched" }
  | { status: "opened-quick-entry" }
  | { status: "started"; taskId: string }
  | { status: "refused"; reason: string };

/**
 * Finds the project an "Ask Orvlet" action names: first by its workspace key
 * (`workspaceIdentity?.trim() || workspacePath`, exactly), then by its name when exactly one open
 * project has that name. A path never matches a remote identity (the key must be equal).
 */
export function matchShortcutProject(
  workspaces: ReadonlyArray<{ windowId: number; workspace: McpBridgeWorkspace }>,
  project: string,
): { ok: true; windowId: number; workspace: McpBridgeWorkspace } | { ok: false; reason: string } {
  const wanted = project.trim();
  const byKey = workspaces.find((entry) => entry.workspace.workspace === wanted);
  if (byKey) return { ok: true, ...byKey };
  const lower = wanted.toLocaleLowerCase("en-US");
  const byName = workspaces.filter(
    (entry) => entry.workspace.name.toLocaleLowerCase("en-US") === lower,
  );
  if (byName.length === 1) return { ok: true, ...byName[0]! };
  if (byName.length > 1) {
    return {
      ok: false,
      reason: `More than one open project is called “${wanted}”. Use the project's folder path instead.`,
    };
  }
  return {
    ok: false,
    reason: `No open project is called “${wanted}”. Open it in Orvlet first; shortcuts never open folders.`,
  };
}

export class ShortcutActionController {
  private pendingAsk = false;

  constructor(private readonly deps: ShortcutActionDeps) {}

  async handle(action: ShortcutAction): Promise<ShortcutActionOutcome> {
    switch (action.kind) {
      case "open-task":
        return this.openTaskLink(action);
      case "open-artifact":
        // Row 1867: the same verified task open, then the window shows the artifact view.
        return this.openTaskLink(
          { kind: "open-task", taskId: action.taskId, workspace: action.workspace },
          { artifactId: action.artifactId, ...(action.anchor ? { anchor: action.anchor } : {}) },
        );
      case "quick-entry":
        return this.deps.openQuickEntry?.()
          ? { status: "opened-quick-entry" }
          : this.refuse("Quick Entry is unavailable.");
      case "search":
        this.deps.logger.info("[shortcuts] search tasks");
        this.deps.openSearch(action.query);
        return { status: "searched" };
      case "ask":
        return this.ask(action);
      case "new-task":
        return this.newTask(action);
    }
  }

  /**
   * `orvlet://shortcuts/new-task?originUrl=…&prompt=…` (row 1854): the one open local project whose Git
   * remote has the link's key gets a new-task draft with the optional prompt. Nothing is started or sent,
   * no folder is opened and no sheet is needed; the user reads the draft and sends it themselves.
   */
  private async newTask(action: Extract<ShortcutAction, { kind: "new-task" }>): Promise<ShortcutActionOutcome> {
    const controller = new AbortController();
    const expiresAt = Date.now() + (this.deps.windowWaitMs ?? SHORTCUT_WINDOW_WAIT_MS);
    const timer = setTimeout(() => controller.abort(), Math.max(0, expiresAt - Date.now()));
    try {
      const windows = await this.waitForWindows(controller.signal);
      if (!windows.length || controller.signal.aborted) return this.refuse("Orvlet has no ready window to open this link.");
      const matches: Array<{ windowId: number; workspace: string }> = [];
      const seen = new Set<string>();
      for (const windowId of windows) {
        const outcome = await this.deps.ask(windowId, "shortcuts.matchOrigin", { origin: action.origin }, controller.signal, expiresAt).catch(() => undefined);
        const parsed = outcome?.ok ? mcpBridgeShortcutMatchOriginResultSchema.safeParse(outcome.result) : undefined;
        if (!parsed?.success) continue;
        for (const workspace of parsed.data.workspaces) {
          if (seen.has(workspace)) continue;
          seen.add(workspace);
          matches.push({ windowId, workspace });
        }
      }
      if (controller.signal.aborted) return this.refuse("Orvlet did not open the link before it expired.");
      if (matches.length === 0) {
        return this.refuse(`No open project has a Git remote for ${action.origin}. Open the project in Orvlet first; links never open folders.`);
      }
      if (matches.length > 1) {
        return this.refuse(`More than one open project has a Git remote for ${action.origin}. Open the one you want and use its own task menu.`);
      }
      const target = matches[0]!;
      const outcome = await this.deps.ask(
        target.windowId,
        "shortcuts.newTask",
        { workspace: target.workspace, ...(action.prompt ? { prompt: action.prompt } : {}) },
        controller.signal,
        expiresAt,
      );
      if (!outcome.ok || !mcpBridgeShortcutNewTaskResultSchema.safeParse(outcome.result).success) {
        return this.refuse(outcome.ok ? "Orvlet could not prepare the new task." : outcome.error.message);
      }
      this.deps.focusWindow?.(target.windowId);
      this.deps.logger.info("[shortcuts] new-task link prefilled a draft");
      return { status: "prefilled", workspace: target.workspace };
    } catch {
      return this.refuse("The new task could not be prepared.");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async openTaskLink(
    action: Extract<ShortcutAction, { kind: "open-task" }>,
    artifact?: { artifactId: string; anchor?: string },
  ): Promise<ShortcutActionOutcome> {
    const controller = new AbortController();
    const expiresAt = Date.now() + (this.deps.windowWaitMs ?? SHORTCUT_WINDOW_WAIT_MS);
    const timer = setTimeout(() => controller.abort(), Math.max(0, expiresAt - Date.now()));
    try {
      const windows = await this.waitForWindows(controller.signal);
      if (!windows.length || controller.signal.aborted)
        return this.refuse("Orvlet has no ready window to open this task.");
      let workspace = action.workspace;
      if (workspace === undefined) {
        const keys = new Set<string>();
        const outcomes = await this.discover(windows, "tasks.list", controller.signal, expiresAt);
        for (const outcome of outcomes) {
          const parsed = outcome?.ok
            ? mcpBridgeResultSchemas["tasks.list"].safeParse(outcome.result)
            : undefined;
          if (!parsed?.success)
            return this.refuse(
              "Orvlet could not check every open workspace. Copy a scoped link from the intended task.",
            );
          if (parsed.success)
            for (const task of parsed.data.tasks)
              if (task.taskId === action.taskId) keys.add(task.workspace);
        }
        if (keys.size !== 1)
          return this.refuse(
            keys.size > 1
              ? "This task ID belongs to more than one workspace. Copy a task link from the intended task."
              : "This task is not listed in an open workspace. Open its workspace and copy a new task link.",
          );
        workspace = [...keys][0]!;
      }
      const target = taskLinkTargetSchema.safeParse({ taskId: action.taskId, workspace });
      if (!target.success) return this.refuse("The task link is invalid.");
      const outcomes = await this.discover(
        windows,
        "workspaces.list",
        controller.signal,
        expiresAt,
      );
      let refusal = "This workspace is not available. Open or connect it in Orvlet first.";
      for (const [index, candidate] of outcomes.entries()) {
        if (controller.signal.aborted) break;
        if (
          !candidate?.ok ||
          !mcpBridgeResultSchemas["workspaces.list"]
            .safeParse(candidate.result)
            .data?.workspaces.some((item) => item.workspace === workspace)
        )
          continue;
        const windowId = windows[index]!;
        const outcome = await this.deps.ask(
          windowId,
          "tasks.open",
          artifact ? { ...target.data, artifact } : target.data,
          controller.signal,
          expiresAt,
        );
        if (controller.signal.aborted) break;
        if (!outcome.ok) {
          refusal = outcome.error.message;
          // Only an explicit refusal or known non-delivery permits trying the next exact owner.
          if (outcome.delivery === "answered" || outcome.delivery === "not-sent") continue;
          return this.refuse(refusal);
        }
        if (!mcpBridgeResultSchemas["tasks.open"].safeParse(outcome.result).success)
          return this.refuse("Orvlet could not open this task.");
        this.deps.focusWindow?.(windowId);
        this.deps.logger.info("[shortcuts] task link opened");
        return { status: "opened-task", taskId: action.taskId };
      }
      return this.refuse(
        controller.signal.aborted
          ? "Orvlet did not open the task before the link expired."
          : refusal,
      );
    } catch {
      return this.refuse("This task is not available in Orvlet.");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async discover(
    windows: number[],
    method: "workspaces.list" | "tasks.list",
    signal: AbortSignal,
    expiresAt: number,
  ) {
    const deadline = Math.min(expiresAt, Date.now() + TASK_LINK_DISCOVERY_TIMEOUT_MS);
    const outcomes = await Promise.allSettled(
      windows.map((id) => this.deps.ask(id, method, {}, signal, deadline)),
    );
    return outcomes.map((outcome) => (outcome.status === "fulfilled" ? outcome.value : undefined));
  }

  private refuse(reason: string, notify = true): ShortcutActionOutcome {
    this.deps.logger.warn("[shortcuts] ask refused");
    if (notify) this.deps.notify(reason);
    return { status: "refused", reason };
  }

  private async waitForWindows(signal: AbortSignal): Promise<number[]> {
    const sleep =
      this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = Date.now() + (this.deps.windowWaitMs ?? SHORTCUT_WINDOW_WAIT_MS);
    let windows = this.deps.windows();
    if (windows.length === 0) this.deps.ensureWindow();
    while (windows.length === 0 && Date.now() < deadline && !signal.aborted) {
      await sleep(250);
      windows = this.deps.windows();
    }
    return windows;
  }

  private async ask(
    action: Extract<ShortcutAction, { kind: "ask" }>,
  ): Promise<ShortcutActionOutcome> {
    // One sheet at a time: a shortcut run in a loop cannot stack confirmations.
    if (this.pendingAsk) {
      return this.refuse(
        "Another shortcut is already waiting for you to start its task in Orvlet.",
        false,
      );
    }
    this.pendingAsk = true;
    const controller = new AbortController();
    try {
      const windows = await this.waitForWindows(controller.signal);
      if (windows.length === 0)
        return this.refuse("Orvlet has no window open to start the task in.");
      const workspaces: Array<{ windowId: number; workspace: McpBridgeWorkspace }> = [];
      const seen = new Set<string>();
      for (const windowId of windows) {
        const outcome = await this.deps.ask(windowId, "workspaces.list", {}, controller.signal);
        if (!outcome.ok) continue;
        const parsed = mcpBridgeResultSchemas["workspaces.list"].safeParse(outcome.result);
        if (!parsed.success) continue;
        for (const workspace of parsed.data.workspaces) {
          if (workspace.noProject || seen.has(workspace.workspace)) continue;
          seen.add(workspace.workspace);
          workspaces.push({ windowId, workspace });
        }
      }
      const match = matchShortcutProject(workspaces, action.project);
      if (!match.ok) return this.refuse(match.reason);

      const confirmation = new AbortController();
      const timer = setTimeout(
        () => confirmation.abort(),
        this.deps.confirmTimeoutMs ?? SHORTCUT_CONFIRM_TIMEOUT_MS,
      );
      let confirmed = false;
      try {
        confirmed = await this.deps.confirmStart(
          match.windowId,
          {
            client: { name: "Shortcuts", version: "1" },
            requesterLabel: SHORTCUT_REQUESTER_LABEL,
            projectName: match.workspace.name,
            workspace: match.workspace.workspace,
            mode: action.mode,
            prompt: action.prompt,
          },
          confirmation.signal,
        );
      } finally {
        clearTimeout(timer);
      }
      if (!confirmed) {
        this.deps.logger.info("[shortcuts] ask not confirmed");
        return { status: "refused", reason: "The task was not started." };
      }
      this.deps.logger.info("[shortcuts] ask confirmed", { mode: action.mode });
      const outcome = await this.deps.ask(
        match.windowId,
        "tasks.start",
        { workspace: match.workspace.workspace, prompt: action.prompt, mode: action.mode },
        controller.signal,
      );
      if (!outcome.ok) return this.refuse(outcome.error.message);
      const parsed = mcpBridgeResultSchemas["tasks.start"].safeParse(outcome.result);
      if (!parsed.success) return this.refuse("Orvlet could not start the task.");
      this.deps.openTask(parsed.data.taskId);
      return { status: "started", taskId: parsed.data.taskId };
    } finally {
      this.pendingAsk = false;
      controller.abort();
    }
  }
}
