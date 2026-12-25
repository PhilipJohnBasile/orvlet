// Inline color previews (specs/file-editor.md, "Editing"): a swatch before each color literal in the
// visible range. Swatches are widgets, never text; clicking an opaque hex swatch opens the system
// color picker and replaces the literal as one undoable change.
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";

const COLOR_FILE_EXTENSIONS = new Set([
  "css", "scss", "sass", "less", "styl", "html", "htm", "xhtml", "vue", "svelte", "svg",
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "json", "jsonc",
]);

export function fileHasColorPreviews(fileName: string): boolean {
  const dot = fileName.lastIndexOf(".");
  return dot !== -1 && COLOR_FILE_EXTENSIONS.has(fileName.slice(dot + 1).toLowerCase());
}

export interface ColorLiteral {
  from: number;
  to: number;
  text: string;
}

const COLOR_PATTERN = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])|\b(?:rgba?|hsla?)\([^()\n]{1,64}\)/gu;
const NUMBER = String.raw`\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|turn|rad)?\s*`;
const FUNCTIONAL = new RegExp(`^(?:rgba?|hsla?)\\((${NUMBER})(?:,|\\s)(${NUMBER})(?:,|\\s)(${NUMBER})(?:(?:,|/)(${NUMBER}))?\\)$`, "iu");

function isValidColor(text: string): boolean {
  if (text.startsWith("#")) return true;
  if (typeof CSS !== "undefined" && typeof CSS.supports === "function") return CSS.supports("color", text);
  return FUNCTIONAL.test(text.replace(/\s+/gu, " "));
}

/** Color literals in `text` (which starts at document position `offset`). */
export function findColorLiterals(text: string, offset = 0): ColorLiteral[] {
  const found: ColorLiteral[] = [];
  COLOR_PATTERN.lastIndex = 0;
  for (let match = COLOR_PATTERN.exec(text); match; match = COLOR_PATTERN.exec(text)) {
    const literal = match[0];
    const before = match.index > 0 ? text[match.index - 1] : "";
    // `&#123;` is an HTML character reference and `a#fff` part of a word, not a color.
    if (literal.startsWith("#") && before && /[\w&#]/u.test(before)) continue;
    if (!isValidColor(literal)) continue;
    found.push({ from: offset + match.index, to: offset + match.index + literal.length, text: literal });
  }
  return found;
}

/** `#rgb` or `#rrggbb` as `#rrggbb`; null for colors the system picker cannot edit (alpha, functions). */
export function pickerHex(literal: string): string | null {
  if (/^#[0-9a-f]{6}$/iu.test(literal)) return literal.toLowerCase();
  if (/^#[0-9a-f]{3}$/iu.test(literal)) {
    return `#${literal.slice(1).split("").map((digit) => digit + digit).join("")}`.toLowerCase();
  }
  return null;
}

class ColorSwatchWidget extends WidgetType {
  constructor(readonly color: string) {
    super();
  }
  override eq(other: ColorSwatchWidget): boolean {
    return other.color === this.color;
  }
  override toDOM(view: EditorView): HTMLElement {
    const swatch = document.createElement("span");
    swatch.className = "cm-color-swatch";
    swatch.style.backgroundColor = this.color;
    swatch.setAttribute("aria-hidden", "true");
    const hex = pickerHex(this.color);
    if (hex) {
      swatch.title = "Choose a color";
      swatch.addEventListener("mousedown", (event) => {
        event.preventDefault();
        openColorPicker(view, swatch, hex);
      });
    }
    return swatch;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

let activePicker: { input: HTMLInputElement; view: EditorView; cleanup(): void } | null = null;

/** Removes the open picker's hidden input (also when the picker was cancelled or the editor closed). */
export function closeColorPicker(view?: EditorView): void {
  if (activePicker && (!view || activePicker.view === view)) activePicker.cleanup();
}

/** The hidden input of the open picker, for tests. */
export function openColorPickerInput(): HTMLInputElement | null {
  return activePicker?.input ?? null;
}

function openColorPicker(view: EditorView, swatch: HTMLElement, hex: string): void {
  // The native picker keeps its input until a color is chosen; opening another one replaces it.
  closeColorPicker();
  // The swatch's own document: a file editor in a popped-out side pane opens its picker there
  // (specs/side-pane-popout-v153-row-1390.md).
  const ownerDocument = swatch.ownerDocument;
  const input = ownerDocument.createElement("input");
  input.type = "color";
  input.value = hex;
  input.style.position = "fixed";
  input.style.opacity = "0";
  input.style.pointerEvents = "none";
  const rect = swatch.getBoundingClientRect();
  input.style.left = `${rect.left}px`;
  input.style.top = `${rect.bottom}px`;
  ownerDocument.body.appendChild(input);
  // A cancelled picker fires no `change`; the input is removed on `cancel`, on the next pointer or
  // key press elsewhere in the window, when another picker opens and when the editor closes.
  const onOutside = (event: Event) => {
    if (event.target !== input) cleanup();
  };
  const cleanup = () => {
    input.remove();
    ownerDocument.removeEventListener("pointerdown", onOutside, true);
    ownerDocument.removeEventListener("keydown", onOutside, true);
    if (activePicker?.input === input) activePicker = null;
  };
  activePicker = { input, view, cleanup };
  input.addEventListener("change", () => {
    const at = view.posAtDOM(swatch);
    const literal = findColorLiterals(view.state.sliceDoc(at, at + 9), at)[0];
    if (literal && literal.from === at && pickerHex(literal.text)) {
      view.dispatch({ changes: { from: literal.from, to: literal.to, insert: input.value }, userEvent: "input.color" });
    }
    cleanup();
  });
  input.addEventListener("cancel", cleanup);
  input.click();
  // Registered after the click that opened the picker, so that click does not close it.
  setTimeout(() => {
    if (activePicker?.input !== input) return;
    ownerDocument.addEventListener("pointerdown", onOutside, true);
    ownerDocument.addEventListener("keydown", onOutside, true);
  }, 0);
}

function buildSwatches(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    for (const literal of findColorLiterals(view.state.sliceDoc(from, to), from)) {
      builder.add(literal.from, literal.from, Decoration.widget({ widget: new ColorSwatchWidget(literal.text), side: -1 }));
    }
  }
  return builder.finish();
}

export function colorSwatches(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(readonly view: EditorView) {
        this.decorations = buildSwatches(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = buildSwatches(update.view);
      }
      destroy() {
        closeColorPicker(this.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}
