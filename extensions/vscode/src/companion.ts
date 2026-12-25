// The companion's behavior (specs/ide-companion.md), independent of VS Code: it publishes and clears
// the editor context over the bridge, keeps its own source id, sequence and paused flag, and runs the
// two commands. Tasks are only started or continued through the bridge methods that show Orvlet's
// confirmation sheet; a failed request is reported, never retried.
import {
  formatIdeContextLocation,
  type IdeContext,
} from "@orvlet/shared/ide-context";
import type {
  McpBridgeMethod,
  McpBridgeParams,
  McpBridgeResult,
  McpBridgeTask,
  McpBridgeTaskMode,
} from "@orvlet/shared/mcp-bridge";
import { buildEditorContext, type EditorState } from "./editorContext.js";
import { taskDiffDocument, type IdeTaskDiffDocument } from "./taskDiffDocument.js";
import { todoPrompt } from "./todoLenses.js";

/** How long a start or send may wait for the user's answer in Orvlet (50 s sheet plus the relay). */
export const CONFIRMATION_TIMEOUT_MS = 80_000;

export interface BridgeCallError {
  code: string;
  message: string;
}

export interface BridgeCaller {
  call<M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, timeoutMs?: number): Promise<McpBridgeResult<M>>;
}

export type CompanionStatus =
  | { kind: "sharing"; location: string | null; secretSkipped: boolean }
  | { kind: "idle" }
  | { kind: "paused" }
  | { kind: "off" }
  | { kind: "not_connected"; message: string }
  | { kind: "no_project" }
  | { kind: "refused"; message: string };

export type TaskChoice = { kind: "new" } | { kind: "task"; task: McpBridgeTask };

export interface CompanionUi {
  setStatus(status: CompanionStatus): void;
  pickTask(tasks: readonly McpBridgeTask[], options: { allowNew: boolean; title: string }): Promise<TaskChoice | undefined>;
  askText(prompt: string): Promise<string | undefined>;
  pickMode(): Promise<McpBridgeTaskMode | undefined>;
  info(message: string, action?: string): Promise<boolean>;
  error(message: string): void;
  showDiff(document: IdeTaskDiffDocument, taskId: string): Promise<void>;
}

export interface CompanionDeps {
  bridge: BridgeCaller;
  ui: CompanionUi;
  app: string;
  /** Random per activation: 8–64 characters of [A-Za-z0-9_-]. */
  source: string;
  /** `orvlet.shareEditorContext`. */
  shareAutomatically(): boolean;
}

function errorOf(error: unknown): BridgeCallError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    return { code: String((error as { code: unknown }).code), message: String((error as { message: unknown }).message) };
  }
  return { code: "internal", message: "The request to Orvlet failed." };
}

const NOT_FOUND_MESSAGE = "Open this folder as a project in Orvlet first.";

export class IdeCompanion {
  private paused = false;
  private sequence = 0;
  private lastKey: string | null = null;
  private lastWorkspace: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: CompanionDeps) {}

  isPaused(): boolean {
    return this.paused;
  }

  /** Editor events (debounced by the caller). Does nothing while paused or turned off. */
  onEditorChanged(state: EditorState): Promise<void> {
    if (this.paused) return Promise.resolve();
    if (!this.deps.shareAutomatically()) return this.serial(() => this.clearLast({ kind: "off" }));
    // A failure is shown in the status; it is not retried until the editor changes again.
    return this.serial(() => this.publish(state, false)).then(
      () => undefined,
      () => undefined,
    );
  }

  pause(): Promise<void> {
    this.paused = true;
    return this.serial(() => this.clearLast({ kind: "paused" }));
  }

  resume(state: EditorState): Promise<void> {
    this.paused = false;
    return this.onEditorChanged(state);
  }

  dispose(): Promise<void> {
    return this.serial(() => this.clearLast({ kind: "idle" }));
  }

  /** Runs publishes and clears one after another, so sequences leave in order. */
  private serial<T>(step: () => Promise<T>): Promise<T> {
    const next = this.queue.then(step, step);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async clearLast(status: CompanionStatus): Promise<void> {
    const workspace = this.lastWorkspace;
    this.lastWorkspace = null;
    this.lastKey = null;
    if (workspace) {
      this.sequence += 1;
      await this.deps.bridge
        .call("context.clear", { workspace, source: this.deps.source, sequence: this.sequence })
        .catch(() => undefined);
    }
    this.deps.ui.setStatus(status);
  }

  /** Returns the published context, or null (the status says why). */
  private async publish(state: EditorState, force: boolean): Promise<{ workspace: string; context: IdeContext } | null> {
    const built = buildEditorContext(state, this.deps.app);
    if (!built.ok) {
      await this.clearLast({ kind: "idle" });
      return null;
    }
    if (this.lastWorkspace && this.lastWorkspace !== built.workspace) await this.clearLast({ kind: "idle" });
    const key = JSON.stringify([built.workspace, built.context]);
    const status: CompanionStatus = {
      kind: "sharing",
      location: formatIdeContextLocation(built.context),
      secretSkipped: built.secretSkipped,
    };
    if (!force && key === this.lastKey) return { workspace: built.workspace, context: built.context };
    this.sequence += 1;
    try {
      await this.deps.bridge.call("context.publish", {
        workspace: built.workspace,
        source: this.deps.source,
        sequence: this.sequence,
        context: built.context,
      });
    } catch (error) {
      this.lastKey = null;
      this.deps.ui.setStatus(this.statusForError(errorOf(error)));
      throw error;
    }
    this.lastKey = key;
    this.lastWorkspace = built.workspace;
    this.deps.ui.setStatus(status);
    return { workspace: built.workspace, context: built.context };
  }

  private statusForError(error: BridgeCallError): CompanionStatus {
    if (error.code === "not_found") return { kind: "no_project" };
    if (error.code === "refused" || error.code === "invalid_params") return { kind: "refused", message: error.message };
    return { kind: "not_connected", message: error.message };
  }

  private report(error: unknown): void {
    const { code, message } = errorOf(error);
    this.deps.ui.error(code === "not_found" && !message ? NOT_FOUND_MESSAGE : message);
  }

  /** "Ask Orvlet about selection": a new task (Start Task sheet) or a message to a task (Send sheet). */
  async askAboutSelection(state: EditorState): Promise<void> {
    const built = buildEditorContext(state, this.deps.app);
    if (!built.ok) {
      this.deps.ui.error(
        built.reason === "untrusted"
          ? "Orvlet only receives context from trusted workspaces."
          : "Open a file of a workspace folder on this Mac first.",
      );
      return;
    }
    let published: { workspace: string; context: IdeContext } | null;
    try {
      published = await this.serial(() => this.publish(state, true));
    } catch (error) {
      this.report(error);
      return;
    }
    if (!published) return;
    const { workspace, context } = published;
    let tasks: McpBridgeTask[];
    try {
      tasks = (await this.deps.bridge.call("tasks.list", { workspace })).tasks;
    } catch (error) {
      this.report(error);
      return;
    }
    const location = formatIdeContextLocation(context) ?? "this file";
    const choice = await this.deps.ui.pickTask(tasks, { allowNew: true, title: `Ask Orvlet about ${location}` });
    if (!choice) return;
    const question = await this.deps.ui.askText(
      choice.kind === "new" ? `Your question about ${location}` : `Your message to “${choice.task.title}”`,
    );
    if (!question?.trim()) return;
    try {
      if (choice.kind === "new") {
        const mode = await this.deps.ui.pickMode();
        if (!mode) return;
        const started = await this.deps.bridge.call(
          "tasks.start",
          { workspace, prompt: question.trim(), mode, context },
          CONFIRMATION_TIMEOUT_MS,
        );
        await this.offerOpen("Orvlet started the task.", started.taskId);
      } else {
        const sent = await this.deps.bridge.call(
          "tasks.send",
          { taskId: choice.task.taskId, text: question.trim(), context },
          CONFIRMATION_TIMEOUT_MS,
        );
        await this.offerOpen("Orvlet sent your message to the task.", sent.taskId);
      }
    } catch (error) {
      const failure = errorOf(error);
      if (failure.code === "refused") await this.deps.ui.info(failure.message);
      else this.deps.ui.error(failure.message);
    }
  }

  /**
   * The CodeLens above a TODO comment (specs/ide-companion.md, "TODO CodeLens"): starts a new task
   * (Orvlet's Start Task sheet confirms it) asking the agent to address that TODO. `state` is the
   * editor with the comment line selected, so the file and the comment travel as the task's context.
   */
  async addressTodo(state: EditorState): Promise<void> {
    const built = buildEditorContext(state, this.deps.app);
    if (!built.ok) {
      this.deps.ui.error(
        built.reason === "untrusted"
          ? "Orvlet only receives context from trusted workspaces."
          : "Open a file of a workspace folder on this Mac first.",
      );
      return;
    }
    const selection = built.context.selection;
    if (!selection) {
      this.deps.ui.error("Orvlet does not receive text from this file because it may contain secrets.");
      return;
    }
    let published: { workspace: string; context: IdeContext } | null;
    try {
      published = await this.serial(() => this.publish(state, true));
    } catch (error) {
      this.report(error);
      return;
    }
    if (!published?.context.selection) return;
    const { workspace, context } = published;
    const mode = await this.deps.ui.pickMode();
    if (!mode) return;
    try {
      const started = await this.deps.bridge.call(
        "tasks.start",
        {
          workspace,
          prompt: todoPrompt({ file: selection.path, line: selection.startLine, text: selection.text.trim() }),
          mode,
          context,
        },
        CONFIRMATION_TIMEOUT_MS,
      );
      await this.offerOpen("Orvlet started the task.", started.taskId);
    } catch (error) {
      const failure = errorOf(error);
      if (failure.code === "refused") await this.deps.ui.info(failure.message);
      else this.deps.ui.error(failure.message);
    }
  }

  private async offerOpen(message: string, taskId: string): Promise<void> {
    if (!(await this.deps.ui.info(message, "Open in Orvlet"))) return;
    await this.deps.bridge.call("tasks.open", { taskId }).catch((error: unknown) => this.report(error));
  }

  /** "Open task in Orvlet": the current folder's tasks, or every task when there is no folder. */
  async openTask(state: EditorState): Promise<void> {
    const built = buildEditorContext(state, this.deps.app);
    try {
      const { tasks } = await this.deps.bridge.call("tasks.list", built.ok ? { workspace: built.workspace } : {});
      if (tasks.length === 0) {
        this.deps.ui.error(built.ok ? "This project has no tasks in Orvlet." : "Orvlet has no tasks to open.");
        return;
      }
      const choice = await this.deps.ui.pickTask(tasks, { allowNew: false, title: "Open task in Orvlet" });
      if (choice?.kind !== "task") return;
      await this.deps.bridge.call("tasks.open", { taskId: choice.task.taskId });
    } catch (error) {
      this.report(error);
    }
  }

  /** Opens only the selected local task's bounded, recorded file-diff projection. */
  async reviewTaskDiff(state: EditorState): Promise<void> {
    const built = buildEditorContext(state, this.deps.app);
    if (!built.ok) {
      this.deps.ui.error(
        built.reason === "untrusted"
          ? "Trust this workspace before reviewing an Orvlet task diff."
          : "Open a file inside a local workspace folder first.",
      );
      return;
    }
    try {
      const { tasks } = await this.deps.bridge.call("tasks.list", { workspace: built.workspace });
      const localTasks = tasks.filter((task) => !task.remote && task.workspace === built.workspace);
      if (localTasks.length === 0) {
        this.deps.ui.error("This project has no local Orvlet tasks to review.");
        return;
      }
      const choice = await this.deps.ui.pickTask(localTasks, {
        allowNew: false,
        title: "Review an Orvlet task diff",
      });
      if (choice?.kind !== "task") return;
      const result = await this.deps.bridge.call("tasks.diff", {
        taskId: choice.task.taskId,
        workspace: built.workspace,
      });
      const document = taskDiffDocument(result);
      if (document.visibleFiles === 0 && document.omittedFiles === 0) {
        this.deps.ui.error("No successful file diffs are available in this task's loaded history.");
        return;
      }
      await this.deps.ui.showDiff(document, choice.task.taskId);
    } catch (error) {
      this.report(error);
    }
  }
}
