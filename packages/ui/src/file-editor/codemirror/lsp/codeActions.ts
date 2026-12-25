// Code actions (⌘.) and rename (F2) for the file editor (specs/file-editor.md, "Language
// intelligence"). Edits are applied with `applyWorkspaceEdit`; a command-only action is run with
// `workspace/executeCommand` (the Host refuses the server's own `workspace/applyEdit`).
import { LSPPlugin } from "@codemirror/lsp-client";
import { StateEffect, StateField } from "@codemirror/state";
import { EditorView, getDialog, showDialog, showTooltip, type Command, type Tooltip } from "@codemirror/view";
import { applyWorkspaceEdit, describeWorkspaceEditResult } from "./applyWorkspaceEdit.js";
import { serverDiagnosticsAt } from "./diagnostics.js";
import { languageFeatureDeps } from "./languageFeatureDeps.js";
import { withServerEditHandler } from "./languageServerClients.js";

export interface LspCodeAction {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edit?: unknown;
  command?: { command: string; arguments?: unknown[]; title?: string } | string;
  arguments?: unknown[];
  data?: unknown;
}

function errorText(error: unknown): string {
  return String((error as { message?: string })?.message ?? error);
}

/** Code actions for [from, to], with the server's diagnostics there as context. */
export async function requestCodeActions(view: EditorView, from: number, to: number, only?: string[]): Promise<LspCodeAction[]> {
  const plugin = LSPPlugin.get(view);
  if (!plugin || !plugin.client.serverCapabilities?.codeActionProvider) return [];
  plugin.client.sync();
  const result = await plugin.client.request("textDocument/codeAction", {
    textDocument: { uri: plugin.uri },
    range: { start: plugin.toPosition(from), end: plugin.toPosition(to) },
    context: { diagnostics: serverDiagnosticsAt(view.state, from, to), triggerKind: 1, ...(only ? { only } : {}) },
  });
  if (!Array.isArray(result)) return [];
  return result
    .filter((item): item is LspCodeAction => typeof item === "object" && item !== null && typeof (item as { title?: unknown }).title === "string")
    .slice(0, 50);
}

/** Applies one code action: resolves it when needed, then its edit, then its command. */
export async function runCodeAction(view: EditorView, action: LspCodeAction): Promise<void> {
  const plugin = LSPPlugin.get(view);
  const deps = view.state.facet(languageFeatureDeps);
  if (!plugin || !deps) return;
  const client = plugin.client;
  let resolved = action;
  const provider = client.serverCapabilities?.codeActionProvider;
  if (!action.edit && action.data !== undefined && typeof provider === "object" && provider?.resolveProvider) {
    resolved = ((await client.request("codeAction/resolve", action)) as LspCodeAction | null) ?? action;
  }
  if (resolved.edit) {
    const result = await client.withMapping((mapping) =>
      applyWorkspaceEdit(view, client, mapping, resolved.edit, { title: resolved.title, userEvent: "input.codeaction" }),
    );
    const summary = describeWorkspaceEditResult(resolved.title, result, deps.workspacePath);
    if (summary) deps.report(summary, result.skipped.length > 0 ? "error" : "info");
  }
  const command = typeof resolved.command === "string" ? { command: resolved.command, arguments: resolved.arguments } : resolved.command;
  if (command?.command) {
    try {
      // A refactoring implemented as a command sends its edit back as `workspace/applyEdit`; it is
      // applied like the action's own edit, only while this command runs.
      await withServerEditHandler(
        client,
        async (params) => {
          const result = await client.withMapping((mapping) =>
            applyWorkspaceEdit(view, client, mapping, params.edit, { title: params.label ?? resolved.title, userEvent: "input.codeaction" }),
          );
          const summary = describeWorkspaceEditResult(resolved.title, result, deps.workspacePath);
          if (summary) deps.report(summary, result.skipped.length > 0 ? "error" : "info");
          return result.skipped.length > 0 ? { applied: false, failureReason: "Some files were not changed." } : { applied: true };
        },
        () => client.request("workspace/executeCommand", { command: command.command, ...(command.arguments ? { arguments: command.arguments } : {}) }),
      );
    } catch (error) {
      deps.report(`The language server could not apply this action here: ${errorText(error)}`, "error");
    }
  }
}

// A small keyboard-accessible menu at the cursor, used for code actions.
const setPicker = StateEffect.define<Tooltip | null>();
const pickerField = StateField.define<Tooltip | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPicker)) return effect.value;
    return transaction.docChanged ? null : value;
  },
  provide: (field) => showTooltip.from(field),
});

function closePicker(view: EditorView): void {
  if (view.state.field(pickerField, false)) view.dispatch({ effects: setPicker.of(null) });
}

export function showCodeActionMenu(view: EditorView, position: number, actions: LspCodeAction[]): void {
  const ordered = [...actions].sort((left, right) => Number(Boolean(right.isPreferred)) - Number(Boolean(left.isPreferred)));
  const tooltip: Tooltip = {
    pos: position,
    above: false,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-orvlet-picker";
      dom.setAttribute("role", "menu");
      dom.setAttribute("aria-label", "Code actions");
      for (const action of ordered) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.className = "cm-orvlet-picker-item";
        button.textContent = action.title;
        button.addEventListener("click", () => {
          closePicker(view);
          view.focus();
          void runCodeAction(view, action).catch((error: unknown) =>
            view.state.facet(languageFeatureDeps)?.report(`${action.title} failed: ${errorText(error)}`, "error"),
          );
        });
        dom.appendChild(button);
      }
      dom.addEventListener("keydown", (event) => {
        const buttons = [...dom.querySelectorAll<HTMLButtonElement>("button")];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "Escape") {
          event.preventDefault();
          closePicker(view);
          view.focus();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          buttons[(index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
        }
      });
      return { dom, mount: () => dom.querySelector("button")?.focus() };
    },
  };
  view.dispatch({ effects: setPicker.of(tooltip) });
}

/** Opens the code action menu for [from, to]. */
export function codeActionsAt(view: EditorView, from: number, to: number): void {
  const deps = view.state.facet(languageFeatureDeps);
  const doc = view.state.doc;
  void requestCodeActions(view, from, to)
    .then((actions) => {
      if (!view.dom.isConnected || view.state.doc !== doc) return;
      if (actions.length === 0) deps?.report("No code actions here.", "info");
      else showCodeActionMenu(view, from, actions);
    })
    .catch((error: unknown) => {
      if (view.dom.isConnected) deps?.report(`Code actions failed: ${errorText(error)}`, "error");
    });
}

export const showCodeActions: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  if (!plugin?.client.serverCapabilities?.codeActionProvider) return false;
  const { from, to } = view.state.selection.main;
  codeActionsAt(view, from, to);
  return true;
};

export async function renameAt(view: EditorView, position: number, newName: string): Promise<void> {
  const plugin = LSPPlugin.get(view);
  const deps = view.state.facet(languageFeatureDeps);
  if (!plugin || !deps) return;
  const client = plugin.client;
  client.sync();
  await client.withMapping(async (mapping) => {
    const edit = await client.request("textDocument/rename", { textDocument: { uri: plugin.uri }, position: plugin.toPosition(position), newName });
    if (!edit) {
      deps.report("The language server cannot rename this.", "error");
      return;
    }
    const result = await applyWorkspaceEdit(view, client, mapping, edit, { title: `Rename to ${newName}`, userEvent: "input.rename" });
    const summary = describeWorkspaceEditResult("Rename", result, deps.workspacePath);
    if (summary) deps.report(summary, result.skipped.length > 0 ? "error" : "info");
  });
}

export const renameSymbol: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  const word = view.state.wordAt(view.state.selection.main.head);
  if (!plugin || !word || !plugin.client.serverCapabilities?.renameProvider) return false;
  const current = view.state.sliceDoc(word.from, word.to);
  const existing = getDialog(view, "cm-orvlet-rename");
  if (existing) {
    const input = existing.dom.querySelector<HTMLInputElement>("input[name=name]");
    if (input) {
      input.value = current;
      input.select();
    }
    return true;
  }
  const { close, result } = showDialog(view, {
    label: "New name",
    input: { name: "name", value: current },
    focus: true,
    submitLabel: "Rename",
    class: "cm-orvlet-rename",
  });
  void result.then((form) => {
    if (!view.dom.isConnected) return;
    view.dispatch({ effects: close });
    const value = (form?.elements.namedItem("name") as HTMLInputElement | null)?.value.trim();
    if (!value || value === current) return;
    void renameAt(view, word.from, value).catch((error: unknown) => {
      if (view.dom.isConnected) {
        view.state.facet(languageFeatureDeps)?.report(`Rename failed: ${errorText(error)}`, "error");
      }
    });
  });
  return true;
};

export const codeActionPicker = pickerField;
