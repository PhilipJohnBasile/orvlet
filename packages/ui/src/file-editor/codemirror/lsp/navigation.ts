// Go to definition (F12) and find references (⇧F12) for the file editor (specs/file-editor.md,
// "Language intelligence"). Locations in this file move the cursor; locations in other files open
// that file at the line through the editor's `openFile`.
import { LSPPlugin } from "@codemirror/lsp-client";
import { EditorSelection, StateEffect, StateField } from "@codemirror/state";
import { EditorView, showPanel, type Command, type Panel } from "@codemirror/view";
import { languageFeatureDeps } from "./languageFeatureDeps.js";
import { fileUriToPath, sameFileUri, type LspRange } from "./workspaceEdit.js";

export interface LspLocation {
  uri: string;
  range: LspRange;
}

function isRange(value: unknown): value is LspRange {
  const range = value as LspRange | undefined;
  return Boolean(range && Number.isInteger(range.start?.line) && Number.isInteger(range.end?.line));
}

/** Location | Location[] | LocationLink[] → locations. */
export function normalizeLocations(value: unknown): LspLocation[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const locations: LspLocation[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.uri === "string" && isRange(record.range)) locations.push({ uri: record.uri, range: record.range });
    else if (typeof record.targetUri === "string" && isRange(record.targetSelectionRange ?? record.targetRange)) {
      locations.push({ uri: record.targetUri, range: (record.targetSelectionRange ?? record.targetRange) as LspRange });
    }
  }
  return locations;
}

function reveal(view: EditorView, location: LspLocation): void {
  if (!view.dom.isConnected) return;
  const plugin = LSPPlugin.get(view);
  const deps = view.state.facet(languageFeatureDeps);
  if (plugin && sameFileUri(location.uri, plugin.uri)) {
    const from = plugin.fromPosition(location.range.start);
    const to = plugin.fromPosition(location.range.end);
    view.dispatch({
      selection: EditorSelection.range(from, to),
      effects: EditorView.scrollIntoView(from, { y: "center" }),
      userEvent: "select.reference",
    });
    view.focus();
    return;
  }
  const path = fileUriToPath(location.uri);
  if (path && deps) deps.openFile(path, location.range.start.line + 1, location.range.start.character + 1);
}

async function buildLocationItems(
  view: EditorView,
  plugin: LSPPlugin,
  deps: { workspacePath: string; readFile(path: string): Promise<{ content: string; sha256: string } | { error: string }> },
  locations: readonly LspLocation[],
): Promise<ReferenceItem[]> {
  const texts = new Map<string, string | null>();
  const items: ReferenceItem[] = [];
  for (const location of locations) {
    const path = fileUriToPath(location.uri) ?? location.uri;
    let lineText = "";
    if (sameFileUri(location.uri, plugin.uri)) {
      const line = view.state.doc.line(Math.min(location.range.start.line + 1, view.state.doc.lines));
      lineText = line.text;
    } else {
      if (!texts.has(path)) {
        const read = await deps.readFile(path);
        texts.set(path, "error" in read ? null : read.content);
      }
      lineText = texts.get(path)?.split("\n")[location.range.start.line] ?? "";
    }
    const relative = path.startsWith(`${deps.workspacePath}/`) ? path.slice(deps.workspacePath.length + 1) : path;
    items.push({ location, label: `${relative}:${location.range.start.line + 1}`, text: lineText.trim().slice(0, 200) });
  }
  return items;
}

export const goToDefinition: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  const deps = view.state.facet(languageFeatureDeps);
  if (!plugin || !plugin.client.serverCapabilities?.definitionProvider) return false;
  const doc = view.state.doc;
  const head = view.state.selection.main.head;
  const position = plugin.toPosition(head);
  plugin.client.sync();
  void plugin.client
    .request("textDocument/definition", { textDocument: { uri: plugin.uri }, position })
    .then(async (result) => {
      if (!view.dom.isConnected || view.state.doc !== doc || view.state.selection.main.head !== head) return;
      const locations = normalizeLocations(result).slice(0, 100);
      if (locations.length === 0) {
        view.state.facet(languageFeatureDeps)?.report("No definition found.", "info");
        return;
      }
      if (locations.length === 1 || !deps) {
        reveal(view, locations[0]!);
        return;
      }
      const items = await buildLocationItems(view, plugin, deps, locations);
      if (!view.dom.isConnected || view.state.doc !== doc) return;
      const title = `${items.length} definitions`;
      view.dispatch({ effects: setReferences.of({ title, items }) });
    })
    .catch((error: unknown) => {
      if (view.dom.isConnected) {
        view.state.facet(languageFeatureDeps)?.report(`Go to definition failed: ${String((error as { message?: string })?.message ?? error)}`, "error");
      }
    });
  return true;
};

interface ReferenceItem {
  location: LspLocation;
  label: string;
  text: string;
}

const setReferences = StateEffect.define<{ title: string; items: ReferenceItem[] } | null>();

const referencesField = StateField.define<{ title: string; items: ReferenceItem[] } | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setReferences)) return effect.value;
    return value;
  },
  provide: (field) => showPanel.from(field, (value) => (value ? (view) => referencesPanel(view, value) : null)),
});

function referencesPanel(view: EditorView, value: { title: string; items: ReferenceItem[] }): Panel {
  const dom = document.createElement("div");
  dom.className = "cm-orvlet-references";
  dom.setAttribute("role", "region");
  dom.setAttribute("aria-label", "References");
  const header = document.createElement("div");
  header.className = "cm-orvlet-references-header";
  const title = document.createElement("span");
  title.textContent = value.title;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Close";
  close.addEventListener("click", () => {
    view.dispatch({ effects: setReferences.of(null) });
    view.focus();
  });
  header.append(title, close);
  const list = document.createElement("ul");
  list.className = "cm-orvlet-references-list";
  for (const item of value.items) {
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-orvlet-reference";
    const where = document.createElement("span");
    where.className = "cm-orvlet-reference-where";
    where.textContent = item.label;
    const text = document.createElement("span");
    text.className = "cm-orvlet-reference-text";
    text.textContent = item.text;
    button.append(where, text);
    button.addEventListener("click", () => reveal(view, item.location));
    row.appendChild(button);
    list.appendChild(row);
  }
  dom.addEventListener("keydown", (event) => {
    const buttons = [...dom.querySelectorAll<HTMLButtonElement>("button.cm-orvlet-reference")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      view.dispatch({ effects: setReferences.of(null) });
      view.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
      next?.focus();
    }
  });
  dom.append(header, list);
  return { dom, top: false, mount: () => dom.querySelector<HTMLButtonElement>("button.cm-orvlet-reference")?.focus() };
}

export const closeReferences: Command = (view) => {
  if (!view.state.field(referencesField, false)) return false;
  view.dispatch({ effects: setReferences.of(null) });
  return true;
};

export const findReferences: Command = (view) => {
  const plugin = LSPPlugin.get(view);
  const deps = view.state.facet(languageFeatureDeps);
  if (!plugin || !deps || !plugin.client.serverCapabilities?.referencesProvider) return false;
  const doc = view.state.doc;
  const position = plugin.toPosition(view.state.selection.main.head);
  plugin.client.sync();
  void plugin.client
    .request("textDocument/references", { textDocument: { uri: plugin.uri }, position, context: { includeDeclaration: true } })
    .then(async (result) => {
      if (!view.dom.isConnected || view.state.doc !== doc) return;
      const locations = normalizeLocations(result).slice(0, 500);
      if (locations.length === 0) {
        deps.report("No references found.", "info");
        return;
      }
      const items = await buildLocationItems(view, plugin, deps, locations);
      if (!view.dom.isConnected || view.state.doc !== doc) return;
      const title = `${items.length} ${items.length === 1 ? "reference" : "references"}`;
      view.dispatch({ effects: setReferences.of({ title, items }) });
    })
    .catch((error: unknown) => {
      if (view.dom.isConnected) {
        deps.report(`Find references failed: ${String((error as { message?: string })?.message ?? error)}`, "error");
      }
    });
  return true;
};

export const referencesExtension = referencesField;
