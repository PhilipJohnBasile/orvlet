// Find and replace for the file editor (specs/file-editor.md, "Find and replace"): an Orvlet-styled
// panel on @codemirror/search with match case, regular expression, whole word and in-selection.
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, type Command, type Panel, type ViewUpdate } from "@codemirror/view";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  searchPanelOpen,
  SearchQuery,
  setSearchQuery,
} from "@codemirror/search";

export const SEARCH_MATCH_COUNT_LIMIT = 5_000;

// In-selection scope -------------------------------------------------------------------------------

/** Sets (or clears, with null) the selection ranges matches are limited to. */
export const setSearchScope = StateEffect.define<ReadonlyArray<{ from: number; to: number }> | null>();

export const searchScopeField = StateField.define<ReadonlyArray<{ from: number; to: number }> | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSearchScope)) return effect.value;
    if (!value || !transaction.docChanged) return value;
    return value.map((range) => ({
      from: transaction.changes.mapPos(range.from, 1),
      to: transaction.changes.mapPos(range.to, -1),
    }));
  },
});

/** The match filter for "In selection"; one stable function so queries compare equal. */
export function inSearchScope(_match: string, state: EditorState, from: number, to: number): boolean {
  const scope = state.field(searchScopeField, false);
  return !scope || scope.some((range) => from >= range.from && to <= range.to);
}

/** Selection ranges to search in: the non-empty ranges of the selection, or null when there are none. */
export function selectionScope(state: EditorState): Array<{ from: number; to: number }> | null {
  const ranges = state.selection.ranges.filter((range) => !range.empty).map((range) => ({ from: range.from, to: range.to }));
  return ranges.length > 0 ? ranges : null;
}

export interface SearchOptions {
  search: string;
  replace: string;
  caseSensitive: boolean;
  regexp: boolean;
  wholeWord: boolean;
  inSelection: boolean;
}

export function buildSearchQuery(options: SearchOptions): SearchQuery {
  return new SearchQuery({
    search: options.search,
    replace: options.replace,
    caseSensitive: options.caseSensitive,
    regexp: options.regexp,
    wholeWord: options.wholeWord,
    ...(options.inSelection ? { test: inSearchScope } : {}),
  });
}

/** Number of matches (bounded) for the query in the state, honoring "In selection". */
export function countMatches(state: EditorState, query: SearchQuery): { count: number; capped: boolean } {
  if (!query.valid) return { count: 0, capped: false };
  const cursor = query.getCursor(state);
  let count = 0;
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const { from, to } = next.value;
    if (query.test && !query.test(state.sliceDoc(from, to), state, from, to)) continue;
    count += 1;
    if (count >= SEARCH_MATCH_COUNT_LIMIT) return { count, capped: true };
  }
  return { count, capped: false };
}

/** The 1-based index of the match equal to the main selection, or 0. */
function currentMatchIndex(state: EditorState, query: SearchQuery): number {
  const selection = state.selection.main;
  if (selection.empty || !query.valid) return 0;
  const cursor = query.getCursor(state, 0, selection.to);
  let index = 0;
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const { from, to } = next.value;
    if (query.test && !query.test(state.sliceDoc(from, to), state, from, to)) continue;
    index += 1;
    if (from === selection.from && to === selection.to) return index;
    if (index >= SEARCH_MATCH_COUNT_LIMIT) break;
  }
  return 0;
}

// Panel -------------------------------------------------------------------------------------------

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

class OrvletSearchPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private readonly findInput: HTMLInputElement;
  private readonly replaceInput: HTMLInputElement;
  private readonly replaceRow: HTMLElement;
  private readonly replaceToggle: HTMLButtonElement;
  private readonly replaceButton: HTMLButtonElement;
  private readonly replaceAllButton: HTMLButtonElement;
  private readonly count: HTMLElement;
  private readonly toggles: Record<"caseSensitive" | "regexp" | "wholeWord" | "inSelection", HTMLButtonElement>;
  private options: SearchOptions;
  private replaceExpanded = false;

  constructor(private readonly view: EditorView) {
    const query = getSearchQuery(view.state);
    this.options = {
      search: query.search,
      replace: query.replace,
      caseSensitive: query.caseSensitive,
      regexp: query.regexp,
      wholeWord: query.wholeWord,
      inSelection: Boolean(query.test) && view.state.field(searchScopeField, false) !== null,
    };
    this.dom = element("div", "cm-orvlet-search", { role: "search", "aria-label": "Find and replace", "data-testid": "file-editor-find" });
    this.dom.addEventListener("keydown", (event) => this.keydown(event));

    const findRow = element("div", "cm-orvlet-search-row");
    this.replaceToggle = this.button("▸", "Toggle replace (⌥⌘F)", () => this.setReplaceExpanded(!this.replaceExpanded));
    this.replaceToggle.dataset.testid = "file-editor-replace-toggle";
    this.replaceToggle.setAttribute("aria-expanded", "false");

    this.findInput = element("input", "cm-orvlet-search-input", {
      type: "text",
      placeholder: "Find",
      "aria-label": "Find",
      "main-field": "true",
      spellcheck: "false",
      "data-testid": "file-editor-find-input",
    });
    this.findInput.value = this.options.search;
    this.findInput.addEventListener("input", () => this.commit({ search: this.findInput.value }));
    this.count = element("span", "cm-orvlet-search-count", { "aria-live": "polite", "data-testid": "file-editor-find-count" });
    this.toggles = {
      caseSensitive: this.toggle("Aa", "Match case", "caseSensitive"),
      regexp: this.toggle(".*", "Regular expression", "regexp"),
      wholeWord: this.toggle("W", "Whole word", "wholeWord"),
      inSelection: this.toggle("Sel", "In selection", "inSelection"),
    };
    const controls = element("div", "cm-orvlet-search-controls");
    controls.append(
      this.count,
      this.toggles.caseSensitive,
      this.toggles.regexp,
      this.toggles.wholeWord,
      this.toggles.inSelection,
      this.button("↑", "Previous match (⇧⌘G)", () => findPrevious(this.view)),
      this.button("↓", "Next match (⌘G)", () => findNext(this.view)),
      this.button("×", "Close (Esc)", () => closeSearchPanel(this.view)),
    );
    findRow.append(this.replaceToggle, this.findInput, controls);

    this.replaceRow = element("div", "cm-orvlet-search-row cm-orvlet-replace-row");
    this.replaceRow.hidden = true;
    this.replaceInput = element("input", "cm-orvlet-search-input", {
      type: "text",
      placeholder: "Replace",
      "aria-label": "Replace",
      spellcheck: "false",
      "data-testid": "file-editor-replace-input",
    });
    this.replaceInput.value = this.options.replace;
    this.replaceInput.addEventListener("input", () => this.commit({ replace: this.replaceInput.value }));
    this.replaceButton = this.button("Replace", "Replace this match (Enter)", () => replaceNext(this.view), "text");
    this.replaceAllButton = this.button("Replace all", "Replace every match as one change (⌘Enter)", () => replaceAll(this.view), "text");
    const replaceControls = element("div", "cm-orvlet-search-controls");
    replaceControls.append(this.replaceButton, this.replaceAllButton);
    this.replaceRow.append(this.replaceInput, replaceControls);
    this.dom.append(findRow, this.replaceRow);
    this.refresh();
  }

  private setReplaceExpanded(expanded: boolean): void {
    this.replaceExpanded = expanded;
    this.replaceRow.hidden = !expanded;
    this.replaceToggle.textContent = expanded ? "▾" : "▸";
    this.replaceToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  }

  private toggle(label: string, title: string, key: keyof typeof this.toggles): HTMLButtonElement {
    const button = this.button(label, title, () => {
      const next = !this.options[key];
      if (key === "inSelection") {
        const scope = next ? selectionScope(this.view.state) : null;
        if (next && !scope) return;
        this.view.dispatch({ effects: setSearchScope.of(scope) });
      }
      this.commit({ [key]: next });
    });
    button.setAttribute("aria-pressed", "false");
    button.dataset.toggle = key;
    return button;
  }

  private button(label: string, title: string, run: () => void, kind: "icon" | "text" = "icon"): HTMLButtonElement {
    const button = element("button", `cm-orvlet-search-button cm-orvlet-search-button-${kind}`, { type: "button", title, "aria-label": title });
    button.textContent = label;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", run);
    return button;
  }

  private commit(patch: Partial<SearchOptions>): void {
    this.options = { ...this.options, ...patch };
    const query = buildSearchQuery(this.options);
    if (!query.eq(getSearchQuery(this.view.state)) || patch.inSelection !== undefined) {
      this.view.dispatch({ effects: setSearchQuery.of(query) });
    }
  }

  private keydown(event: KeyboardEvent): void {
    const target = event.target;
    if (event.key === "Escape") {
      event.preventDefault();
      closeSearchPanel(this.view);
      this.view.focus();
    } else if (event.key === "Enter" && target === this.findInput) {
      event.preventDefault();
      (event.shiftKey ? findPrevious : findNext)(this.view);
    } else if (event.key === "Enter" && target === this.replaceInput) {
      event.preventDefault();
      ((event.metaKey || event.ctrlKey) ? replaceAll : replaceNext)(this.view);
    }
  }

  private refresh(): void {
    const query = getSearchQuery(this.view.state);
    const inSelection = Boolean(query.test) && this.view.state.field(searchScopeField, false) !== null;
    // Keep internal options synchronized with external setSearchQuery updates (e.g. ⌘E).
    this.options = {
      search: query.search,
      replace: query.replace,
      caseSensitive: query.caseSensitive,
      regexp: query.regexp,
      wholeWord: query.wholeWord,
      inSelection,
    };
    for (const [key, button] of Object.entries(this.toggles)) {
      const on = key === "inSelection" ? inSelection : Boolean(query[key as "caseSensitive" | "regexp" | "wholeWord"]);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    }
    const canScope = inSelection || selectionScope(this.view.state) !== null;
    this.toggles.inSelection.disabled = !canScope;
    this.toggles.inSelection.title = canScope ? "In selection" : "Select text first to search in selection";

    if (this.findInput.value !== query.search && document.activeElement !== this.findInput) this.findInput.value = query.search;
    if (this.replaceInput.value !== query.replace && document.activeElement !== this.replaceInput) this.replaceInput.value = query.replace;

    const canReplace = Boolean(query.search) && query.valid;
    this.replaceButton.disabled = !canReplace;
    this.replaceAllButton.disabled = !canReplace;

    if (!query.search) {
      this.count.textContent = "";
      this.count.dataset.invalid = "false";
    } else if (query.regexp && !query.valid) {
      this.count.textContent = "Invalid regular expression";
      this.count.dataset.invalid = "true";
    } else {
      this.count.dataset.invalid = "false";
      const { count, capped } = countMatches(this.view.state, query);
      const current = count > 0 ? currentMatchIndex(this.view.state, query) : 0;
      this.count.textContent = count === 0 ? "No results" : `${current > 0 ? `${current} of ` : ""}${count}${capped ? "+" : ""}`;
    }
  }

  update(update: ViewUpdate): void {
    const queryChanged = update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setSearchQuery)));
    if (update.docChanged || update.selectionSet || queryChanged) this.refresh();
  }

  mount(): void {
    this.focusFind();
  }

  focusFind(): void {
    this.findInput.focus();
    this.findInput.select();
  }

  focusReplace(): void {
    this.setReplaceExpanded(true);
    this.replaceInput.focus();
    this.replaceInput.select();
  }
}

const panelsByView = new WeakMap<EditorView, OrvletSearchPanel>();

/** Opens the search panel, or re-focuses and selects its find input if already open. */
export const openFindPanel: Command = (view) => {
  openSearchPanel(view);
  panelsByView.get(view)?.focusFind();
  return true;
};

/** Opens the panel with the replace row expanded and focused (⌥⌘F). */
export const openFindAndReplace: Command = (view) => {
  openSearchPanel(view);
  panelsByView.get(view)?.focusReplace();
  return true;
};

/** Uses the main selection as the search text without opening the panel (⌘E). */
export const useSelectionForFind: Command = (view) => {
  const selection = view.state.selection.main;
  if (selection.empty) return false;
  const text = view.state.sliceDoc(selection.from, selection.to);
  const current = getSearchQuery(view.state);
  const query = new SearchQuery({
    search: current.regexp ? text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") : text,
    replace: current.replace,
    caseSensitive: current.caseSensitive,
    regexp: current.regexp,
    wholeWord: current.wholeWord,
    ...(current.test ? { test: current.test } : {}),
  });
  view.dispatch({ effects: setSearchQuery.of(query) });
  return true;
};

export { findNext, findPrevious, openSearchPanel, searchPanelOpen };

export function orvletSearch(): Extension {
  return [
    searchScopeField,
    search({
      top: true,
      createPanel: (view) => {
        const panel = new OrvletSearchPanel(view);
        panelsByView.set(view, panel);
        return panel;
      },
      scrollToMatch: (range) => EditorView.scrollIntoView(range, { y: "center" }),
    }),
    EditorView.theme({
      ".cm-orvlet-search": {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        padding: "6px 8px",
        fontFamily: "var(--font-sans)",
        fontSize: "var(--text-ui-sm, 12px)",
      },
      ".cm-orvlet-search-row": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px" },
      ".cm-orvlet-replace-row": { paddingLeft: "28px" },
      ".cm-orvlet-search-controls": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px", marginLeft: "auto" },
      ".cm-orvlet-search-input": {
        flex: "1 1 120px",
        minWidth: "100px",
        height: "24px",
        padding: "0 8px",
        borderRadius: "6px",
        border: "1px solid var(--color-input-border)",
        backgroundColor: "var(--color-input)",
        color: "var(--color-foreground)",
        outline: "none",
        font: "inherit",
      },
      ".cm-orvlet-search-input:focus-visible": {
        borderColor: "var(--color-input-border-focused)",
        backgroundColor: "var(--color-input-focused)",
        outline: "2px solid var(--color-ring)",
        outlineOffset: "1px",
      },
      ".cm-orvlet-search-count": {
        flex: "none",
        minWidth: "5ch",
        color: "var(--color-foreground-subtle)",
        fontVariantNumeric: "tabular-nums",
      },
      ".cm-orvlet-search-count[data-invalid='true']": { color: "var(--color-warning)" },
      ".cm-orvlet-search-button": {
        flex: "none",
        height: "24px",
        borderRadius: "6px",
        border: "1px solid transparent",
        backgroundColor: "transparent",
        color: "var(--color-foreground-subtle)",
        font: "inherit",
        cursor: "pointer",
      },
      ".cm-orvlet-search-button:disabled": {
        opacity: "0.45",
        cursor: "default",
      },
      ".cm-orvlet-search-button:focus-visible": {
        outline: "2px solid var(--color-ring)",
        outlineOffset: "1px",
      },
      ".cm-orvlet-search-button-icon": { minWidth: "24px", padding: "0 4px", fontFamily: "var(--font-mono)" },
      ".cm-orvlet-search-button-text": { padding: "0 8px", border: "1px solid var(--color-border)", color: "var(--color-foreground)" },
      ".cm-orvlet-search-button:not(:disabled):hover": { backgroundColor: "var(--color-hover)", color: "var(--color-foreground)" },
      ".cm-orvlet-search-button[aria-pressed='true']": {
        backgroundColor: "var(--color-selected)",
        color: "var(--color-foreground)",
        borderColor: "var(--color-border)",
      },
    }),
  ];
}
