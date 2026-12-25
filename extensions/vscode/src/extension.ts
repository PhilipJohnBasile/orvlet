// VS Code glue of the Orvlet companion (specs/ide-companion.md): reads the editor into a plain
// EditorState, debounces editor events, shows the status bar item and the pickers, and calls the
// bridge with the client the CLI uses. All behavior lives in companion.ts.
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { callMcpBridge, resolveMcpBridgeFilePath } from "@orvlet/shared/mcp-bridge-client";
import type { McpBridgeTask } from "@orvlet/shared/mcp-bridge";
import { IdeCompanion, type BridgeCaller, type CompanionStatus, type CompanionUi, type TaskChoice } from "./companion.js";
import type { EditorDocument, EditorState } from "./editorContext.js";
import { TASK_DIFF_SCHEME, TaskDiffContents } from "./taskDiffDocument.js";
import { findTodoComments, todoLensAllowed } from "./todoLenses.js";

const DEBOUNCE_MS = 400;

function documentOf(uri: vscode.Uri, untitled = false): EditorDocument {
  return { scheme: uri.scheme, fsPath: uri.fsPath, untitled };
}

/** The editor as the companion sees it. Selections ending at column 0 do not count that line. */
export function readEditorState(lines?: { startLine: number; endLine: number }): EditorState {
  const editor = vscode.window.activeTextEditor;
  const openTabs: EditorDocument[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText) openTabs.push(documentOf(tab.input.uri));
    }
  }
  if (!editor) return { trusted: vscode.workspace.isTrusted, openTabs };
  const { document, selection } = editor;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  let selected: { startLine: number; endLine: number; text: string } | undefined;
  if (lines) {
    // A CodeLens passes the lines of its comment; the text is read from the document, never from the lens.
    const range = new vscode.Range(new vscode.Position(lines.startLine - 1, 0), new vscode.Position(lines.endLine, 0));
    selected = { startLine: lines.startLine, endLine: lines.endLine, text: document.getText(range) };
  } else if (!selection.isEmpty) {
    const endLine =
      selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
    selected = { startLine: selection.start.line + 1, endLine: endLine + 1, text: document.getText(selection) };
  }
  return {
    trusted: vscode.workspace.isTrusted,
    active: {
      ...documentOf(document.uri, document.isUntitled),
      ...(folder ? { folder: { scheme: folder.uri.scheme, fsPath: folder.uri.fsPath } } : {}),
      ...(selected ? { selection: selected } : {}),
      diagnostics: vscode.languages.getDiagnostics(document.uri).map((diagnostic) => ({
        severity: diagnostic.severity,
        message: diagnostic.message,
        start: diagnostic.range.start,
        end: diagnostic.range.end,
        ...(diagnostic.source ? { source: diagnostic.source } : {}),
        ...(diagnostic.code !== undefined ? { code: diagnostic.code } : {}),
      })),
    },
    openTabs,
  };
}

function statusText(status: CompanionStatus): { text: string; tooltip: string } {
  switch (status.kind) {
    case "sharing":
      return {
        text: "$(link) Orvlet",
        tooltip: status.secretSkipped
          ? `Sharing ${status.location ?? "this file"} with Orvlet. Selection and diagnostics are not shared: the file may contain secrets. Click to pause.`
          : `Sharing ${status.location ?? "this file"} with Orvlet. Click to pause.`,
      };
    case "paused":
      return { text: "$(debug-pause) Orvlet: paused", tooltip: "Sharing with Orvlet is paused. Click to resume." };
    case "off":
      return { text: "Orvlet", tooltip: "Automatic sharing is off (orvlet.shareEditorContext)." };
    case "idle":
      return { text: "Orvlet", tooltip: "Nothing is shared: no file of a workspace folder is active. Click to pause." };
    case "no_project":
      return { text: "$(circle-slash) Orvlet", tooltip: "Open this folder as a project in Orvlet to share with it." };
    case "refused":
      return { text: "$(warning) Orvlet", tooltip: status.message };
    case "not_connected":
      return { text: "$(debug-disconnect) Orvlet: not connected", tooltip: status.message };
  }
}

function taskItems(tasks: readonly McpBridgeTask[], allowNew: boolean) {
  const items: Array<vscode.QuickPickItem & { choice: TaskChoice }> = [];
  if (allowNew) items.push({ label: "$(add) New task…", description: "Orvlet asks you to confirm it", choice: { kind: "new" } });
  for (const task of tasks) {
    items.push({ label: task.title, description: `${task.status} · ${task.project}`, choice: { kind: "task", task } });
  }
  return items;
}

export function activate(context: vscode.ExtensionContext): void {
  const version = context.extension.packageJSON.version ?? "0.0.0";
  const client = { name: vscode.env.appName.slice(0, 100) || "VS Code", version: version.slice(0, 50) };
  const bridge: BridgeCaller = {
    call: (method, params, timeoutMs) => {
      const configured = vscode.workspace.getConfiguration("orvlet").get<string>("bridgeFile")?.trim();
      const bridgeFilePath = configured || resolveMcpBridgeFilePath(process.env);
      return callMcpBridge(method, params, { bridgeFilePath, client, ...(timeoutMs ? { timeoutMs } : {}) });
    },
  };
  const diffContents = new TaskDiffContents();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(TASK_DIFF_SCHEME, {
      provideTextDocumentContent: (uri) => diffContents.get(uri.path),
    }),
  );
  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  context.subscriptions.push(statusItem);
  const ui: CompanionUi = {
    setStatus(status) {
      const { text, tooltip } = statusText(status);
      statusItem.text = text;
      statusItem.tooltip = tooltip;
      statusItem.command = status.kind === "paused" ? "orvlet.resumeSharing" : "orvlet.pauseSharing";
      statusItem.show();
    },
    async pickTask(tasks, options) {
      const picked = await vscode.window.showQuickPick(taskItems(tasks, options.allowNew), {
        placeHolder: options.title,
        ignoreFocusOut: true,
      });
      return picked?.choice;
    },
    async askText(prompt) {
      return await vscode.window.showInputBox({
        prompt,
        ignoreFocusOut: true,
        validateInput: (value) => (value.length > 20_000 ? "At most 20,000 characters." : undefined),
      });
    },
    async pickMode() {
      const picked = await vscode.window.showQuickPick(
        [
          { label: "Ask before changes", mode: "ask" as const },
          { label: "Plan", description: "No changes", mode: "plan" as const },
        ],
        { placeHolder: "How should the task run?", ignoreFocusOut: true },
      );
      return picked?.mode;
    },
    async info(message, action) {
      const answer = action
        ? await vscode.window.showInformationMessage(message, action)
        : await vscode.window.showInformationMessage(message);
      return Boolean(action) && answer === action;
    },
    error(message) {
      void vscode.window.showErrorMessage(message);
    },
    async showDiff(document, taskId) {
      // Served by the content provider below: read-only, never asks to save, diff language.
      const uri = vscode.Uri.from({ scheme: TASK_DIFF_SCHEME, path: diffContents.add(taskId, document) });
      const editorDocument = await vscode.workspace.openTextDocument(uri);
      const shown =
        editorDocument.languageId === document.language
          ? editorDocument
          : await vscode.languages.setTextDocumentLanguage(editorDocument, document.language);
      await vscode.window.showTextDocument(shown, { preview: false });
    },
  };
  const companion = new IdeCompanion({
    bridge,
    ui,
    app: vscode.env.appName,
    source: randomBytes(16).toString("base64url"),
    shareAutomatically: () => vscode.workspace.getConfiguration("orvlet").get<boolean>("shareEditorContext") !== false,
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void companion.onEditorChanged(readEditorState());
    }, DEBOUNCE_MS);
  };
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(schedule),
    vscode.window.onDidChangeTextEditorSelection(schedule),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() === vscode.window.activeTextEditor?.document.uri.toString()) schedule();
    }),
    vscode.languages.onDidChangeDiagnostics((event) => {
      const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
      if (activeUri && event.uris.some((uri) => uri.toString() === activeUri)) schedule();
    }),
    vscode.window.tabGroups.onDidChangeTabs(schedule),
    vscode.workspace.onDidGrantWorkspaceTrust(schedule),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("orvlet")) schedule();
    }),
    vscode.commands.registerCommand("orvlet.askAboutSelection", () => companion.askAboutSelection(readEditorState())),
    // Row 1869: a CodeLens above each TODO comment starts a task for it.
    vscode.languages.registerCodeLensProvider(
      { scheme: "file" },
      {
        provideCodeLenses: (document) => {
          if (
            !todoLensAllowed({
              scheme: document.uri.scheme,
              fsPath: document.uri.fsPath,
              trusted: vscode.workspace.isTrusted,
              enabled: vscode.workspace.getConfiguration("orvlet").get<boolean>("todoCodeLens") !== false,
            }) ||
            !vscode.workspace.getWorkspaceFolder(document.uri)
          )
            return [];
          return findTodoComments(document.getText()).map(
            (todo) =>
              new vscode.CodeLens(new vscode.Range(new vscode.Position(todo.line, 0), new vscode.Position(todo.line, 0)), {
                title: "Ask Orvlet to address this TODO",
                command: "orvlet.addressTodo",
                arguments: [document.uri.toString(), todo.line + 1],
              }),
          );
        },
      },
    ),
    vscode.commands.registerCommand("orvlet.addressTodo", (uri, line) => {
      const active = vscode.window.activeTextEditor;
      if (typeof line !== "number" || !active || active.document.uri.toString() !== uri) {
        void vscode.window.showErrorMessage("Open the file that contains the TODO first.");
        return;
      }
      return companion.addressTodo(readEditorState({ startLine: line, endLine: line }));
    }),
    vscode.commands.registerCommand("orvlet.openTask", () => companion.openTask(readEditorState())),
    vscode.commands.registerCommand("orvlet.reviewTaskDiff", () => companion.reviewTaskDiff(readEditorState())),
    vscode.commands.registerCommand("orvlet.pauseSharing", () => companion.pause()),
    vscode.commands.registerCommand("orvlet.resumeSharing", () => companion.resume(readEditorState())),
    {
      dispose: () => {
        if (timer) clearTimeout(timer);
        void companion.dispose();
      },
    },
  );
  schedule();
}

export function deactivate(): void {
  // Subscriptions dispose the companion, which clears what it shared.
}
