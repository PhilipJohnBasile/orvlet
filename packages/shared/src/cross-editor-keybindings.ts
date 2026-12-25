/**
 * Cross-editor keybinding translation (specs/cross-editor-compatibility.md). Pure: no I/O, no
 * network, changes no setting. VS Code/Cursor keybindings for commands with a fixed Orvlet
 * equivalent become Orvlet shortcut bindings; everything else is reported per binding, never
 * approximated.
 */
import {
  CROSS_EDITOR_FILE_MAX_BYTES,
  type CrossEditorFileProvenanceInput,
} from "./cross-editor-addons.js";
import {
  parseCrossEditorJson,
  type CrossEditorPiece,
  type CrossEditorProvenance,
  type CrossEditorStatus,
} from "./cross-editor-translation.js";
import {
  serializeShortcutBinding,
  type ParsedShortcutBinding,
  type ShortcutCommandId,
} from "./shortcutCommands.js";

const MAX_KEYBINDINGS_PER_FILE = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function provenanceOf(input: CrossEditorFileProvenanceInput): CrossEditorProvenance {
  return {
    ...(input.fileLabel ? { fileLabel: input.fileLabel } : {}),
    ...(input.publisher ? { publisher: input.publisher } : {}),
    ...(input.license ? { license: input.license } : {}),
  };
}

/** VS Code/Cursor commands with a fixed, unambiguous Orvlet shortcut equivalent. Nothing else maps. */
export const VS_CODE_COMMAND_EQUIVALENTS: Readonly<Record<string, ShortcutCommandId>> = {
  "workbench.action.showCommands": "openCommandCenter",
  "workbench.action.openSettings": "openSettings",
  "workbench.action.openSettings2": "openSettings",
  "workbench.action.toggleSidebarVisibility": "toggleSidebar",
  "workbench.action.terminal.toggleTerminal": "toggleTerminal",
  "workbench.action.zoomIn": "zoomIn",
  "workbench.action.zoomOut": "zoomOut",
  "workbench.action.zoomReset": "resetZoom",
  "workbench.action.newWindow": "newWindow",
  "workbench.action.openFolder": "openWorkspace",
};

export interface TranslatedKeybinding {
  commandId: ShortcutCommandId;
  binding: string;
  fromCommand: string;
}

export interface CrossEditorKeybindingsReport {
  provenance: CrossEditorProvenance;
  pieces: CrossEditorPiece[];
  ignoredPlatformVariants: string[];
}

export interface CrossEditorKeybindingsTranslation {
  bindings: TranslatedKeybinding[];
  error?: string;
  report: CrossEditorKeybindingsReport;
}

const VS_CODE_KEY_NAMES: Readonly<Record<string, string>> = {
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  enter: "Enter",
  tab: "Tab",
  esc: "Escape",
  escape: "Escape",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  equal: "=",
  minus: "-",
};

function convertVsCodeKey(rawKey: string): string | null {
  const parts = rawKey.trim().split("+");
  const keyToken = parts[parts.length - 1]?.toLowerCase() ?? "";
  if (keyToken === "") return null;
  const parsed: ParsedShortcutBinding = {
    cmdOrCtrl: false,
    ctrl: false,
    alt: false,
    shift: false,
    altGr: false,
    key: "",
  };
  for (const rawModifier of parts.slice(0, -1)) {
    const modifier = rawModifier.toLowerCase();
    if (modifier === "ctrl") parsed.ctrl = true;
    else if (modifier === "shift") parsed.shift = true;
    else if (modifier === "alt" || modifier === "option") parsed.alt = true;
    else if (modifier === "cmd" || modifier === "meta" || modifier === "win")
      parsed.cmdOrCtrl = true;
    else return null;
  }
  const functionKey = /^f(\d{1,2})$/u.exec(keyToken);
  parsed.key =
    VS_CODE_KEY_NAMES[keyToken] ?? (functionKey ? `F${Number(functionKey[1])}` : keyToken);
  return serializeShortcutBinding(parsed);
}

/**
 * Converts VS Code/Cursor keybinding entries into Orvlet shortcut bindings. Pure: changes no
 * setting. Only commands in the equivalence table convert; every entry yields exactly one report
 * piece, and unmapped commands, `when` clauses, chords, removal entries and unserializable keys
 * produce no binding.
 */
export function translateVsCodeKeybindings(
  entries: unknown,
  input: CrossEditorFileProvenanceInput = {},
): CrossEditorKeybindingsTranslation {
  const report: CrossEditorKeybindingsReport = {
    provenance: provenanceOf(input),
    pieces: [],
    ignoredPlatformVariants: [],
  };
  if (!Array.isArray(entries))
    return { bindings: [], error: "The keybindings are not a JSON array.", report };
  const bindings: TranslatedKeybinding[] = [];
  for (const entry of entries.slice(0, MAX_KEYBINDINGS_PER_FILE)) {
    if (!isRecord(entry)) {
      report.pieces.push({
        kind: "keybinding",
        status: "unsupported",
        detail: "Not a keybinding object; nothing was bound.",
      });
      continue;
    }
    const command = stringField(entry, "command");
    const rawKey = stringField(entry, "mac") ?? stringField(entry, "key");
    for (const platform of ["linux", "win"] as const) {
      if (stringField(entry, platform))
        report.ignoredPlatformVariants.push(`${command ?? "(no command)"}: ${platform}`);
    }
    const piece = (status: CrossEditorStatus, detail: string): void => {
      report.pieces.push({
        kind: command ?? "keybinding",
        status,
        detail,
        ...(rawKey ? { items: [rawKey] } : {}),
      });
    };
    if (!command) {
      piece("unsupported", "The entry declares no command; nothing was bound.");
      continue;
    }
    if (command.startsWith("-")) {
      piece(
        "unsupported",
        "Removal entries unbind a VS Code default Orvlet does not own; nothing was changed.",
      );
      continue;
    }
    if (entry.args !== undefined) {
      piece(
        "unsupported",
        "The entry passes command arguments Orvlet shortcuts cannot carry; nothing was bound.",
      );
      continue;
    }
    if (!rawKey) {
      piece("unsupported", "The entry declares no key; nothing was bound.");
      continue;
    }
    if (rawKey.trim().split(/\s+/u).length > 1) {
      piece("unsupported", "Key chords (several presses in sequence) have no Orvlet binding form.");
      continue;
    }
    const commandId = VS_CODE_COMMAND_EQUIVALENTS[command];
    if (!commandId) {
      piece(
        "metadata-only",
        "No Orvlet shortcut command is equivalent to this command; listed only, no binding is changed.",
      );
      continue;
    }
    const when = stringField(entry, "when");
    if (when) {
      piece(
        "metadata-only",
        `Applies only when "${when}", a condition Orvlet cannot evaluate; listed only, no binding is changed.`,
      );
      continue;
    }
    const binding = convertVsCodeKey(rawKey);
    if (!binding) {
      piece("unsupported", `"${rawKey}" is not a key combination Orvlet shortcuts can serialize.`);
      continue;
    }
    bindings.push({ commandId, binding, fromCommand: command });
    piece("translatable", `Becomes the Orvlet shortcut ${commandId} = ${binding}.`);
  }
  if (entries.length > MAX_KEYBINDINGS_PER_FILE) {
    report.pieces.push({
      kind: "keybinding",
      status: "unsupported",
      detail: `Entries past the first ${MAX_KEYBINDINGS_PER_FILE} were not read.`,
      count: entries.length - MAX_KEYBINDINGS_PER_FILE,
    });
  }
  return { bindings, report };
}

/** Converts a VS Code/Cursor `keybindings.json` file. Pure, like `translateVsCodeKeybindings`. */
export function translateVsCodeKeybindingsFile(
  text: string,
  input: CrossEditorFileProvenanceInput = {},
): CrossEditorKeybindingsTranslation {
  const report: CrossEditorKeybindingsReport = {
    provenance: provenanceOf(input),
    pieces: [],
    ignoredPlatformVariants: [],
  };
  if (new TextEncoder().encode(text).byteLength > CROSS_EDITOR_FILE_MAX_BYTES)
    return { bindings: [], error: "The keybindings file is larger than 256 KiB.", report };
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok)
    return {
      bindings: [],
      error: "The keybindings file is not valid JSON (comments and trailing commas are allowed).",
      report,
    };
  return translateVsCodeKeybindings(parsed.value, input);
}
