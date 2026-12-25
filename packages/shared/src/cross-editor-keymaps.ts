/**
 * JetBrains keymap XML → Orvlet shortcut bindings (specs/cross-editor-compatibility.md, "JetBrains
 * keymaps"). Pure: no I/O, changes no setting. A keymap file (exported from Settings → Keymap, or
 * the `keymaps/*.xml` of a keymap plugin) is scanned as data — no DOM, no DTD, no entities beyond
 * the five predefined ones. Only actions with a fixed, unambiguous Orvlet equivalent convert; every
 * action entry yields one report piece, exactly like the VS Code keybinding translator.
 */
import { CROSS_EDITOR_FILE_MAX_BYTES, type CrossEditorFileProvenanceInput } from "./cross-editor-addons.js";
import type {
  CrossEditorKeybindingsReport,
  CrossEditorKeybindingsTranslation,
  TranslatedKeybinding,
} from "./cross-editor-keybindings.js";
import type { CrossEditorStatus } from "./cross-editor-translation.js";
import { serializeShortcutBinding, type ParsedShortcutBinding, type ShortcutCommandId } from "./shortcutCommands.js";

const MAX_ACTIONS = 2000;

/**
 * JetBrains action ids with a fixed, unambiguous Orvlet shortcut equivalent. Nothing else maps:
 * editor-level actions (Find, Back, CloseContent, …) act on a different object in Orvlet and stay
 * listed only.
 */
export const JETBRAINS_ACTION_EQUIVALENTS: Readonly<Record<string, ShortcutCommandId>> = {
  GotoAction: "openCommandCenter",
  ShowSettings: "openSettings",
  ActivateTerminalToolWindow: "toggleTerminal",
  ZoomInIdeAction: "zoomIn",
  ZoomOutIdeAction: "zoomOut",
  ResetIdeZoom: "resetZoom",
};

const KEY_NAMES: Readonly<Record<string, string>> = {
  COMMA: ",",
  PERIOD: ".",
  SLASH: "/",
  BACK_SLASH: "\\",
  SEMICOLON: ";",
  QUOTE: "'",
  BACK_QUOTE: "`",
  OPEN_BRACKET: "[",
  CLOSE_BRACKET: "]",
  EQUALS: "=",
  PLUS: "=",
  MINUS: "-",
  UP: "ArrowUp",
  DOWN: "ArrowDown",
  LEFT: "ArrowLeft",
  RIGHT: "ArrowRight",
  HOME: "Home",
  END: "End",
  PAGE_UP: "PageUp",
  PAGE_DOWN: "PageDown",
  DELETE: "Delete",
  INSERT: "Insert",
  ENTER: "Enter",
  TAB: "Tab",
  ESCAPE: "Escape",
};

function decodeAttribute(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function attributes(tag: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of tag.matchAll(/([A-Za-z_:-]+)\s*=\s*("([^"]*)"|'([^']*)')/gu))
    found.set(match[1]!, decodeAttribute(match[3] ?? match[4] ?? ""));
  return found;
}

/** Converts one JetBrains keystroke (`shift meta A`, `control alt F7`) to an Orvlet binding, or null. */
export function convertJetBrainsKeystroke(keystroke: string): string | null {
  const parts = keystroke.trim().split(/\s+/u);
  const keyToken = parts.pop();
  if (!keyToken) return null;
  const parsed: ParsedShortcutBinding = { cmdOrCtrl: false, ctrl: false, alt: false, shift: false, altGr: false, key: "" };
  for (const modifier of parts.map((part) => part.toLowerCase())) {
    if (modifier === "control" || modifier === "ctrl") parsed.ctrl = true;
    else if (modifier === "shift") parsed.shift = true;
    else if (modifier === "alt") parsed.alt = true;
    else if (modifier === "meta") parsed.cmdOrCtrl = true;
    else if (modifier === "altgraph") parsed.altGr = true;
    else return null;
  }
  const upper = keyToken.toUpperCase();
  const functionKey = /^F(\d{1,2})$/u.exec(upper);
  parsed.key =
    KEY_NAMES[upper] ??
    (functionKey ? `F${Number(functionKey[1])}` : /^[A-Z0-9]$/u.test(upper) ? upper.toLowerCase() : keyToken);
  return serializeShortcutBinding(parsed);
}

/** Translates a JetBrains keymap XML file. Pure, like `translateVsCodeKeybindingsFile`. */
export function translateJetBrainsKeymapFile(
  text: string,
  input: CrossEditorFileProvenanceInput = {},
): CrossEditorKeybindingsTranslation & { keymapName?: string; parent?: string } {
  const report: CrossEditorKeybindingsReport = {
    provenance: {
      ...(input.fileLabel ? { fileLabel: input.fileLabel } : {}),
      ...(input.publisher ? { publisher: input.publisher } : {}),
      ...(input.license ? { license: input.license } : {}),
    },
    pieces: [],
    ignoredPlatformVariants: [],
  };
  if (new TextEncoder().encode(text).byteLength > CROSS_EDITOR_FILE_MAX_BYTES)
    return { bindings: [], error: "The keymap file is larger than 256 KiB.", report };
  if (/<!DOCTYPE|<!ENTITY/iu.test(text))
    return { bindings: [], error: "The keymap declares a DTD or entities, which are not read.", report };
  const body = text.replace(/<!--[\s\S]*?-->/gu, "");
  const root = /<keymap\b([^>]*)>/u.exec(body);
  if (!root) return { bindings: [], error: "The file is not a JetBrains keymap (no <keymap> element).", report };
  const rootAttributes = attributes(root[1]!);
  const keymapName = rootAttributes.get("name");
  const parent = rootAttributes.get("parent");
  if (keymapName) report.provenance.sourceName = keymapName;
  const bindings: TranslatedKeybinding[] = [];
  const actionPattern = /<action\b([^>]*?)(\/>|>([\s\S]*?)<\/action>)/gu;
  let count = 0;
  for (const match of body.matchAll(actionPattern)) {
    count += 1;
    if (count > MAX_ACTIONS) continue;
    const id = attributes(match[1]!).get("id")?.trim();
    const inner = match[3] ?? "";
    const piece = (status: CrossEditorStatus, detail: string, items?: string[]) =>
      report.pieces.push({ kind: id ?? "action", status, detail, ...(items && items.length > 0 ? { items } : {}) });
    if (!id) {
      piece("unsupported", "The action names no id; nothing was bound.");
      continue;
    }
    const shortcuts = [...inner.matchAll(/<keyboard-shortcut\b([^>]*)\/?>/gu)].map((shortcut) => attributes(shortcut[1]!));
    const others = [...inner.matchAll(/<(mouse-shortcut|keyboard-gesture-shortcut|keyboard-gesture|abbreviation)\b/gu)].map((other) => other[1]!);
    const keystrokes = shortcuts.map((shortcut) =>
      [shortcut.get("first-keystroke"), shortcut.get("second-keystroke")].filter(Boolean).join(", "),
    );
    if (shortcuts.length === 0 && others.length === 0) {
      piece("unsupported", "An empty action removes its inherited shortcuts; Orvlet does not own those defaults, so nothing was changed.");
      continue;
    }
    if (shortcuts.length === 0) {
      piece("unsupported", `Only ${[...new Set(others)].join(", ")} entries, which have no Orvlet binding form; nothing was bound.`);
      continue;
    }
    const commandId = JETBRAINS_ACTION_EQUIVALENTS[id];
    if (!commandId) {
      piece("metadata-only", "No Orvlet shortcut command is equivalent to this action; listed only, no binding is changed.", keystrokes);
      continue;
    }
    let bound = false;
    const refused: string[] = [];
    for (const shortcut of shortcuts) {
      const first = shortcut.get("first-keystroke");
      if (!first) continue;
      if (shortcut.get("second-keystroke")) {
        refused.push(`${first}, ${shortcut.get("second-keystroke")} (a two-keystroke chord)`);
        continue;
      }
      const binding = convertJetBrainsKeystroke(first);
      if (!binding) {
        refused.push(`${first} (not a key combination Orvlet shortcuts can serialize)`);
        continue;
      }
      if (bound) {
        refused.push(`${first} (an additional shortcut; the first convertible one is used)`);
        continue;
      }
      bound = true;
      bindings.push({ commandId, binding, fromCommand: id });
      piece("translatable", `Becomes the Orvlet shortcut ${commandId} = ${binding}.`, [first]);
    }
    if (!bound) piece("unsupported", `No shortcut of this action converts: ${refused.join("; ")}.`, keystrokes);
    else if (refused.length > 0)
      report.pieces.push({ kind: id, status: "metadata-only", detail: `Not converted: ${refused.join("; ")}.`, items: refused });
    if (others.length > 0)
      report.pieces.push({ kind: id, status: "unsupported", detail: `Its ${[...new Set(others)].join(", ")} entries have no Orvlet binding form.` });
  }
  if (count > MAX_ACTIONS)
    report.pieces.push({ kind: "action", status: "unsupported", detail: `Actions past the first ${MAX_ACTIONS} were not read.`, count: count - MAX_ACTIONS });
  if (count === 0) return { bindings, error: "The keymap declares no actions.", report, ...(keymapName ? { keymapName } : {}) };
  return {
    bindings,
    report,
    ...(keymapName ? { keymapName } : {}),
    ...(parent ? { parent } : {}),
  };
}
