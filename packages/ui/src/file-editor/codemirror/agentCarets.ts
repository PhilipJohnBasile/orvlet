// Agent carets (specs/ghost-caret-indicators.md, "Display"): an original CodeMirror extension that
// draws where agents and subagents are working in the file. It only displays what it is given with
// `setAgentCarets`; the presence itself comes from the tasks' live tool calls (useAgentPresence).
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { agentPresenceText, type AgentPresence } from "../agentPresence.js";

export const setAgentCarets = StateEffect.define<{ presences: readonly AgentPresence[]; now: number }>();

/** The most lines a reading range highlights. */
const MAX_RANGE_LINES = 200;

interface CaretsState {
  presences: readonly AgentPresence[];
  now: number;
}

export const agentCaretsField = StateField.define<CaretsState>({
  create: () => ({ presences: [], now: 0 }),
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setAgentCarets)) return { presences: effect.value.presences, now: effect.value.now };
    return value;
  },
});

class CaretWidget extends WidgetType {
  constructor(readonly colorIndex: number, readonly active: boolean) {
    super();
  }
  override eq(other: CaretWidget): boolean {
    return other.colorIndex === this.colorIndex && other.active === this.active;
  }
  override toDOM(): HTMLElement {
    const bar = document.createElement("span");
    bar.className = `cm-agent-caret cm-agent-color-${this.colorIndex}${this.active ? "" : " cm-agent-recent"}`;
    bar.setAttribute("aria-hidden", "true");
    return bar;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

class LabelWidget extends WidgetType {
  constructor(readonly text: string, readonly colorIndex: number, readonly active: boolean) {
    super();
  }
  override eq(other: LabelWidget): boolean {
    return other.text === this.text && other.colorIndex === this.colorIndex && other.active === this.active;
  }
  override toDOM(): HTMLElement {
    const label = document.createElement("span");
    label.className = `cm-agent-label cm-agent-color-${this.colorIndex}${this.active ? "" : " cm-agent-recent"}`;
    label.textContent = this.text;
    label.setAttribute("aria-hidden", "true");
    return label;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** The 1-based line a presence points at in this document, or null for a file-level presence. */
export function presenceLine(state: EditorState, presence: AgentPresence): { line: number; endLine: number } | null {
  const doc = state.doc;
  if (presence.locate !== undefined) {
    const at = doc.toString().indexOf(presence.locate);
    if (at < 0) return null;
    const start = doc.lineAt(at).number;
    const end = doc.lineAt(Math.min(doc.length, at + presence.locate.length)).number;
    return { line: start, endLine: end };
  }
  if (presence.line === undefined) return null;
  const line = Math.min(Math.max(1, presence.line), doc.lines);
  const endLine = Math.min(Math.max(line, presence.endLine ?? line), doc.lines, line + MAX_RANGE_LINES - 1);
  return { line, endLine };
}

function build(state: EditorState, value: CaretsState): DecorationSet {
  const entries: { from: number; decoration: Decoration }[] = [];
  const labelsByLine = new Map<number, AgentPresence[]>();
  for (const presence of value.presences) {
    const place = presenceLine(state, presence);
    if (!place) continue;
    const first = state.doc.line(place.line);
    entries.push({ from: first.from, decoration: Decoration.widget({ widget: new CaretWidget(presence.colorIndex, presence.active), side: -1 }) });
    if (presence.action === "reading" || presence.action === "editing") {
      for (let number = place.line; number <= place.endLine; number += 1) {
        entries.push({
          from: state.doc.line(number).from,
          decoration: Decoration.line({ class: `cm-agent-range cm-agent-color-${presence.colorIndex}${presence.active ? "" : " cm-agent-recent"}` }),
        });
      }
    }
    const list = labelsByLine.get(place.line) ?? [];
    list.push(presence);
    labelsByLine.set(place.line, list);
  }
  for (const [number, list] of labelsByLine) {
    const line = state.doc.line(number);
    for (const presence of list) {
      entries.push({ from: line.to, decoration: Decoration.widget({ widget: new LabelWidget(agentPresenceText(presence, value.now), presence.colorIndex, presence.active), side: 3 }) });
    }
  }
  // One range line decoration per line and color; Decoration.set sorts the rest.
  const seen = new Set<string>();
  const ranges = entries.filter((entry) => {
    const spec = entry.decoration.spec as { widget?: unknown; class?: string };
    if (spec.widget) return true;
    const key = `${entry.from}:${spec.class}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return Decoration.set(
    ranges.map((entry) => entry.decoration.range(entry.from)),
    true,
  );
}

const caretDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    // Built only when the presence changes; a keystroke only maps the decorations (no search).
    const changed = transaction.effects.some((effect) => effect.is(setAgentCarets));
    if (changed) return build(transaction.state, transaction.state.field(agentCaretsField));
    return transaction.docChanged ? value.map(transaction.changes) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const COLORS = [
  "var(--color-terminal-blue, #3b82f6)",
  "var(--color-terminal-magenta, #c026d3)",
  "var(--color-terminal-green, #16a34a)",
  "var(--color-terminal-yellow, #ca8a04)",
  "var(--color-terminal-cyan, #0891b2)",
  "var(--color-terminal-red, #dc2626)",
];

const colorRules = Object.fromEntries(
  COLORS.flatMap((color, index) => [
    [`.cm-agent-caret.cm-agent-color-${index}`, { borderLeftColor: color }],
    [`.cm-agent-label.cm-agent-color-${index}`, { color, borderColor: color }],
    [`.cm-line.cm-agent-range.cm-agent-color-${index}`, { backgroundColor: `color-mix(in srgb, ${color} 8%, transparent)` }],
  ]),
);

const caretTheme = EditorView.baseTheme({
  ".cm-agent-caret": { borderLeft: "2px solid", marginLeft: "-1px", marginRight: "-1px", pointerEvents: "none" },
  ".cm-agent-label": {
    border: "1px solid",
    borderRadius: "3px",
    padding: "0 4px",
    marginLeft: "8px",
    fontSize: "0.85em",
    fontStyle: "normal",
    pointerEvents: "none",
    whiteSpace: "nowrap",
  },
  ".cm-agent-recent": { opacity: "0.5" },
  ...colorRules,
});

export function agentCarets(): Extension {
  return [agentCaretsField, caretDecorations, caretTheme];
}
