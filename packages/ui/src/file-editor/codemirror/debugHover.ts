// Debugger hover (row 2685, specs/debug-workbench.md "Hover values"): while the program is paused, hovering an identifier
// shows its value; a value with fields or items can be expanded in place, and each level is fetched only when expanded.
import { hoverTooltip, type Tooltip } from "@codemirror/view";

export interface HoverValue {
  value: string;
  type?: string | undefined;
  /** 0 when the value has no children. */
  variablesReference: number;
}
export interface HoverChild extends HoverValue {
  name: string;
}
export interface DebugInspector {
  evaluate(expression: string): Promise<HoverValue>;
  children(reference: number): Promise<HoverChild[]>;
}

const IDENTIFIER_CHAIN = /[\p{L}\p{N}_$]+(?:\.[\p{L}\p{N}_$]+)*/gu;

/** The identifier or dotted chain (`user.name`) under offset `pos` in `line`, or null. */
export function expressionAt(line: string, pos: number): { from: number; to: number; text: string } | null {
  for (const match of line.matchAll(IDENTIFIER_CHAIN)) {
    const from = match.index ?? 0;
    const to = from + match[0].length;
    if (pos >= from && pos <= to) return /^\d/u.test(match[0]) ? null : { from, to, text: match[0] };
  }
  return null;
}

function row(name: string | null, value: HoverValue, inspector: DebugInspector, depth: number): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "cm-debug-hover-row";
  wrapper.style.paddingLeft = `${depth * 12}px`;
  const line = document.createElement("div");
  const expandable = value.variablesReference > 0;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.textContent = expandable ? "▸" : " ";
  toggle.disabled = !expandable;
  toggle.setAttribute("aria-label", "Expand");
  toggle.style.cssText = "border:none;background:transparent;color:inherit;cursor:pointer;width:1.2em";
  const label = document.createElement("span");
  label.textContent = `${name === null ? "" : `${name}: `}${value.value}`;
  line.append(toggle, label);
  wrapper.append(line);
  if (expandable) {
    let state: "closed" | "open" = "closed";
    const holder = document.createElement("div");
    wrapper.append(holder);
    toggle.addEventListener("click", () => {
      if (state === "open") {
        holder.replaceChildren();
        toggle.textContent = "▸";
        state = "closed";
        return;
      }
      state = "open";
      toggle.textContent = "▾";
      holder.textContent = "Loading…";
      inspector.children(value.variablesReference).then(
        (children) => {
          holder.replaceChildren(...children.map((child) => row(child.name, child, inspector, depth + 1)));
          if (children.length === 0) holder.textContent = "(empty)";
        },
        (error: unknown) => {
          holder.textContent = error instanceof Error ? error.message : "Could not load the fields.";
        },
      );
    });
  }
  return wrapper;
}

/** The tooltip body for an evaluated value (exported for tests). */
export function renderHoverValue(expression: string, value: HoverValue, inspector: DebugInspector): HTMLElement {
  const root = document.createElement("div");
  root.className = "cm-debug-hover";
  root.style.cssText = "padding:4px 8px;font-family:var(--font-mono, monospace);font-size:0.9em;max-height:18rem;overflow:auto";
  root.dataset.testid = "debug-hover";
  root.append(row(expression, value, inspector, 0));
  return root;
}

/** A hover tooltip active only while `getInspector()` returns an inspector (the program is paused). */
export function debugHover(getInspector: () => DebugInspector | null) {
  return hoverTooltip(
    async (view, pos): Promise<Tooltip | null> => {
      const inspector = getInspector();
      if (!inspector) return null;
      const line = view.state.doc.lineAt(pos);
      const hit = expressionAt(line.text, pos - line.from);
      if (!hit) return null;
      let value: HoverValue;
      try {
        value = await inspector.evaluate(hit.text);
      } catch {
        return null;
      }
      return { pos: line.from + hit.from, end: line.from + hit.to, above: true, create: () => ({ dom: renderHoverValue(hit.text, value, inspector) }) };
    },
    { hideOnChange: true },
  );
}
