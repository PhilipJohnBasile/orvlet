// Inline review of agent edits (specs/editor-agent-hunk-review.md; ledger row 1686): each pending
// hunk shows the lines it removed above the lines it added, with Accept and Reject buttons. The hunks
// and the actions come from the review store through FileEditor; this extension only draws them.
import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { useEffect, type RefObject } from "react";
import type { AgentHunk } from "../agentHunkReview.js";

export interface AgentHunkDisplay {
  hunks: readonly AgentHunk[];
  /** False while the draft has unsaved changes, a write is running or the file changed outside. */
  actionable: boolean;
  onAccept(hunkId: string): void;
  onReject(hunkId: string): void;
}

export const setAgentHunks = StateEffect.define<AgentHunkDisplay | null>();

class HunkHeaderWidget extends WidgetType {
  constructor(
    private readonly hunk: AgentHunk,
    private readonly display: AgentHunkDisplay,
    private readonly index: number,
    private readonly total: number,
  ) {
    super();
  }

  override eq(other: HunkHeaderWidget): boolean {
    return other.hunk.id === this.hunk.id && other.display.actionable === this.display.actionable && other.index === this.index && other.total === this.total;
  }

  toDOM(): HTMLElement {
    const root = document.createElement("div");
    root.className = "cm-agentHunk";
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", `Agent change ${this.index + 1} of ${this.total}`);
    root.dataset.testid = "agent-hunk";
    root.dataset.hunkId = this.hunk.id;
    const bar = document.createElement("div");
    bar.className = "cm-agentHunk-bar";
    const label = document.createElement("span");
    label.className = "cm-agentHunk-label";
    label.textContent = `Agent change ${this.index + 1} of ${this.total}`;
    bar.append(label);
    for (const [kind, text] of [["accept", "Accept"], ["reject", "Reject"]] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `cm-agentHunk-${kind}`;
      button.textContent = text;
      button.dataset.testid = `agent-hunk-${kind}`;
      button.disabled = !this.display.actionable;
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", (event) => {
        event.preventDefault();
        if (kind === "accept") this.display.onAccept(this.hunk.id);
        else this.display.onReject(this.hunk.id);
      });
      bar.append(button);
    }
    root.append(bar);
    for (const line of this.hunk.removed) {
      const removed = document.createElement("div");
      removed.className = "cm-agentHunk-removed";
      removed.textContent = line || " ";
      root.append(removed);
    }
    return root;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function build(state: EditorState, display: AgentHunkDisplay | null): DecorationSet {
  if (!display || display.hunks.length === 0) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  const doc = state.doc;
  const added = Decoration.line({ class: "cm-agentHunk-added" });
  display.hunks.forEach((hunk, index) => {
    // The header sits above the hunk's first current line (after the last line for an ending deletion).
    const atEnd = hunk.newStart >= doc.lines;
    const anchorLine = doc.line(Math.min(hunk.newStart + 1, doc.lines));
    const position = atEnd ? anchorLine.to : anchorLine.from;
    ranges.push(Decoration.widget({ widget: new HunkHeaderWidget(hunk, display, index, display.hunks.length), block: true, side: atEnd ? 1 : -1 }).range(position));
    for (let offset = 0; offset < hunk.newLines; offset += 1) {
      const lineNumber = hunk.newStart + offset + 1;
      if (lineNumber > doc.lines) break;
      const line = doc.line(lineNumber);
      ranges.push(added.range(line.from));
    }
  });
  return Decoration.set(ranges, true);
}

const agentHunkField = StateField.define<{ display: AgentHunkDisplay | null; decorations: DecorationSet }>({
  create: () => ({ display: null, decorations: Decoration.none }),
  update(value, transaction) {
    let display = value.display;
    for (const effect of transaction.effects) if (effect.is(setAgentHunks)) display = effect.value;
    // Any edit of the document makes the hunks' line numbers stale: they are hidden until FileEditor
    // sends the hunks of the new text (it does so only for a clean draft).
    if (transaction.docChanged && display === value.display) return { display: null, decorations: Decoration.none };
    if (display === value.display) return value;
    return { display, decorations: build(transaction.state, display) };
  },
  provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
});

const agentHunkTheme = EditorView.baseTheme({
  ".cm-agentHunk": {
    borderTop: "1px solid var(--color-border)",
    fontFamily: "var(--font-sans)",
  },
  ".cm-agentHunk-bar": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    padding: "3px 8px",
    fontSize: "var(--text-ui-sm, 12px)",
  },
  ".cm-agentHunk-label": { color: "var(--color-foreground-subtle)", flex: "1" },
  ".cm-agentHunk-bar button": {
    fontSize: "var(--text-ui-sm, 12px)",
    padding: "1px 8px",
    borderRadius: "6px",
    border: "1px solid var(--color-border)",
    background: "transparent",
    color: "var(--color-foreground)",
    cursor: "pointer",
  },
  ".cm-agentHunk-bar button:hover:not(:disabled)": { background: "var(--color-hover)" },
  ".cm-agentHunk-bar button:focus-visible": {
    outline: "2px solid var(--color-ring)",
    outlineOffset: "1px",
  },
  ".cm-agentHunk-bar button:disabled": { opacity: "0.5", cursor: "default" },
  ".cm-agentHunk-removed": {
    background: "color-mix(in srgb, var(--color-diff-removed) 22%, transparent)",
    textDecoration: "line-through",
    whiteSpace: "pre",
    padding: "0 6px",
    fontFamily: "var(--font-mono, monospace)",
  },
  ".cm-agentHunk-added": {
    background: "color-mix(in srgb, var(--color-diff-added) 22%, transparent)",
  },
});

export function agentHunks(): Extension {
  return [agentHunkField, agentHunkTheme];
}

/** Sends the current hunks to the view, again after every load of the file (`baseVersion`). */
export function useAgentHunkDisplay(viewRef: RefObject<EditorView | null>, display: AgentHunkDisplay | null, baseVersion: string): void {
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setAgentHunks.of(display) });
  }, [display, baseVersion, viewRef]);
}
