// Orvlet-styled Go to Line / Column panel (specs/file-editor.md, "Go to line / column").
// Accepts `line`, `line:col`, `:line`, `:line:col`, and relative `+N` / `-N` jumps.
import { EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, showPanel, type Command, type Panel } from "@codemirror/view";

export interface GoToTarget {
  line: number;
  column: number;
}

/**
 * Parses `line`, `line:col`, `:line`, `:line:col`, `+N`, `-N`, `+N:col`, `-N:col`.
 * Relative jumps clamp cleanly into `1..totalLines`; absolute lines outside `1..totalLines` return null.
 */
export function parseEditorGoToTarget(
  raw: string,
  totalLines: number,
  currentLine: number,
): GoToTarget | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const maxLine = Math.max(1, totalLines);
  const relativeMatch = /^([+-])(\d+)(?::(\d+))?$/u.exec(trimmed);
  if (relativeMatch) {
    const sign = relativeMatch[1] === "-" ? -1 : 1;
    const delta = Number(relativeMatch[2]);
    if (!Number.isSafeInteger(delta)) return null;
    const line = Math.min(maxLine, Math.max(1, currentLine + sign * delta));
    const column = relativeMatch[3] ? Math.max(1, Number(relativeMatch[3])) : 1;
    return Number.isSafeInteger(column) ? { line, column } : null;
  }
  const absoluteMatch = /^:?(\d+)(?::(\d+))?$/u.exec(trimmed);
  if (!absoluteMatch) return null;
  const line = Number(absoluteMatch[1]);
  if (!Number.isSafeInteger(line) || line < 1 || line > maxLine) return null;
  const column = absoluteMatch[2] ? Math.max(1, Number(absoluteMatch[2])) : 1;
  return Number.isSafeInteger(column) ? { line, column } : null;
}

/** Moves the main cursor to 1-based `(line, column)` and centers it in the viewport. */
export function jumpToLineColumn(view: EditorView, lineNumber: number, column = 1): void {
  const clampedLine = Math.min(Math.max(1, lineNumber), view.state.doc.lines);
  const line = view.state.doc.line(clampedLine);
  const clampedCol = Math.min(Math.max(1, column), line.length + 1);
  const pos = line.from + clampedCol - 1;
  view.dispatch({
    selection: EditorSelection.cursor(pos),
    effects: EditorView.scrollIntoView(pos, { y: "center" }),
    userEvent: "select.goto",
  });
}

const setGoToLineOpen = StateEffect.define<boolean>();

const goToLineField = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setGoToLineOpen)) return effect.value;
    }
    return value;
  },
  provide: (field) => showPanel.from(field, (open) => (open ? (view) => createGoToLinePanel(view) : null)),
});

const panelsByView = new WeakMap<EditorView, HTMLInputElement>();

function createGoToLinePanel(view: EditorView): Panel {
  const dom = document.createElement("form");
  dom.className = "cm-orvlet-goto";
  dom.setAttribute("role", "search");
  dom.setAttribute("aria-label", "Go to line or column");
  dom.dataset.testid = "file-editor-goto-line";

  const label = document.createElement("label");
  label.className = "cm-orvlet-goto-label";
  label.textContent = "Go to line";
  const inputId = `cm-orvlet-goto-${Math.random().toString(36).slice(2, 8)}`;
  label.htmlFor = inputId;

  const currentLine = view.state.doc.lineAt(view.state.selection.main.head).number;
  const totalLines = view.state.doc.lines;

  const input = document.createElement("input");
  input.id = inputId;
  input.type = "text";
  input.className = "cm-orvlet-goto-input";
  input.placeholder = `1–${totalLines}, line:col, or +/−N`;
  input.setAttribute("aria-label", "Line and optional column");
  input.spellcheck = false;
  input.value = String(currentLine);
  input.dataset.testid = "file-editor-goto-line-input";
  panelsByView.set(view, input);

  const hint = document.createElement("span");
  hint.className = "cm-orvlet-goto-hint";
  hint.setAttribute("aria-live", "polite");
  hint.textContent = `of ${totalLines}`;

  const go = document.createElement("button");
  go.type = "submit";
  go.className = "cm-orvlet-goto-button";
  go.textContent = "Go";

  const close = document.createElement("button");
  close.type = "button";
  close.className = "cm-orvlet-goto-button cm-orvlet-goto-close";
  close.textContent = "×";
  close.title = "Close (Esc)";
  close.setAttribute("aria-label", "Close go to line");

  const dismiss = () => {
    view.dispatch({ effects: setGoToLineOpen.of(false) });
    view.focus();
  };

  close.addEventListener("mousedown", (event) => event.preventDefault());
  close.addEventListener("click", dismiss);

  input.addEventListener("input", () => {
    const lines = view.state.doc.lines;
    const here = view.state.doc.lineAt(view.state.selection.main.head).number;
    const target = parseEditorGoToTarget(input.value, lines, here);
    if (!input.value.trim()) {
      hint.textContent = `of ${lines}`;
      hint.dataset.invalid = "false";
    } else if (!target) {
      hint.textContent = `Enter 1–${lines} or line:col`;
      hint.dataset.invalid = "true";
    } else {
      hint.textContent = target.column > 1 ? `Ln ${target.line}, Col ${target.column}` : `Ln ${target.line} of ${lines}`;
      hint.dataset.invalid = "false";
    }
  });

  dom.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
  });

  dom.addEventListener("submit", (event) => {
    event.preventDefault();
    const lines = view.state.doc.lines;
    const here = view.state.doc.lineAt(view.state.selection.main.head).number;
    const target = parseEditorGoToTarget(input.value, lines, here);
    if (!target) {
      hint.textContent = `Enter 1–${lines} or line:col`;
      hint.dataset.invalid = "true";
      input.focus();
      input.select();
      return;
    }
    jumpToLineColumn(view, target.line, target.column);
    view.dispatch({ effects: setGoToLineOpen.of(false) });
    view.focus();
  });

  dom.append(label, input, hint, go, close);

  return {
    dom,
    top: false,
    mount() {
      input.focus();
      input.select();
    },
    destroy() {
      if (panelsByView.get(view) === input) panelsByView.delete(view);
    },
  };
}

export const openGoToLine: Command = (view) => {
  if (view.state.field(goToLineField, false)) {
    const existing = panelsByView.get(view);
    if (existing) {
      existing.value = String(view.state.doc.lineAt(view.state.selection.main.head).number);
      existing.focus();
      existing.select();
      return true;
    }
  }
  view.dispatch({ effects: setGoToLineOpen.of(true) });
  return true;
};

export const closeGoToLine: Command = (view) => {
  if (!view.state.field(goToLineField, false)) return false;
  view.dispatch({ effects: setGoToLineOpen.of(false) });
  view.focus();
  return true;
};

const goToLineTheme = EditorView.theme({
  ".cm-orvlet-goto": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "4px 8px",
    fontFamily: "var(--font-sans)",
    fontSize: "var(--text-ui-sm, 12px)",
  },
  ".cm-orvlet-goto-label": {
    flex: "none",
    color: "var(--color-foreground-subtle)",
    fontWeight: "500",
  },
  ".cm-orvlet-goto-input": {
    flex: "1 1 110px",
    minWidth: "96px",
    maxWidth: "220px",
    height: "24px",
    padding: "0 8px",
    borderRadius: "6px",
    border: "1px solid var(--color-input-border)",
    backgroundColor: "var(--color-input)",
    color: "var(--color-foreground)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-ui-sm, 12px)",
    outline: "none",
  },
  ".cm-orvlet-goto-input:focus-visible": {
    borderColor: "var(--color-input-border-focused)",
    backgroundColor: "var(--color-input-focused)",
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-orvlet-goto-hint": {
    flex: "0 1 auto",
    color: "var(--color-foreground-subtle)",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-orvlet-goto-hint[data-invalid='true']": {
    color: "var(--color-warning)",
  },
  ".cm-orvlet-goto-button": {
    flex: "none",
    height: "24px",
    padding: "0 8px",
    borderRadius: "6px",
    border: "1px solid var(--color-border)",
    backgroundColor: "transparent",
    color: "var(--color-foreground)",
    font: "inherit",
    cursor: "pointer",
  },
  ".cm-orvlet-goto-button:hover": {
    backgroundColor: "var(--color-hover)",
  },
  ".cm-orvlet-goto-button:focus-visible": {
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-orvlet-goto-close": {
    marginLeft: "auto",
    minWidth: "24px",
    padding: "0 4px",
    borderColor: "transparent",
    color: "var(--color-foreground-subtle)",
    fontFamily: "var(--font-mono)",
  },
});

export function orvletGoToLine(): Extension {
  return [goToLineField, goToLineTheme];
}
