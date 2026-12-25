/**
 * Cross-editor import orchestration (specs/cross-editor-compatibility.md, "Import surface").
 * Pure: dispatches a user-chosen file kind to the existing snippet/keybinding translators and
 * manifest inspectors and normalizes the outcome into one per-item result list for review.
 * Stores, applies, fetches and executes nothing; applying stays with the clips and
 * shortcut-override owners after the user reviews these items.
 */
import type { ContextualClipInput } from "./contextualClips.js";
import {
  CROSS_EDITOR_FILE_MAX_BYTES,
  translateVsCodeSnippetsFile,
  type CrossEditorFileProvenanceInput,
  type CrossEditorSnippetsTranslation,
} from "./cross-editor-addons.js";
import {
  translateVsCodeKeybindingsFile,
  type CrossEditorKeybindingsTranslation,
  type TranslatedKeybinding,
} from "./cross-editor-keybindings.js";
import { translateJetBrainsKeymapFile } from "./cross-editor-keymaps.js";
import type { EditorAddon } from "./editor-addons.js";
import {
  planExecutableTranslation,
  type ExecutableTranslationPlan,
} from "./cross-editor-executable.js";
import {
  inspectJetBrainsPluginXml,
  inspectNovaExtensionManifest,
  inspectVsCodeExtensionManifest,
  type CrossEditorExtensionReport,
} from "./cross-editor-manifest.js";
import {
  parseCrossEditorJson,
  type CrossEditorProvenance,
  type CrossEditorStatus,
} from "./cross-editor-translation.js";
import { generateOrvletExtensionSkeleton, type SkeletonResult } from "./cross-editor-skeleton.js";
import type { ShortcutCommandId } from "./shortcutCommands.js";

export type CrossEditorImportKind =
  | "vscode-snippets"
  | "vscode-keybindings"
  | "jetbrains-keymap"
  | "vscode-manifest"
  | "jetbrains-manifest"
  | "nova-manifest"
  /** A package read from Open VSX (`reviewOpenVsxAddonPackage`); never a local file kind. */
  | "open-vsx-package";

export interface CrossEditorImportItem {
  /** Stable per-result key: `<kind>:<index>`. */
  id: string;
  label: string;
  status: CrossEditorStatus;
  detail: string;
  /** True when a checked item can be saved/applied through its Orvlet owner. */
  applicable: boolean;
  /** Conflicting and non-applicable items are never selected by default. */
  selectedByDefault: boolean;
  conflict?: string;
  /** What a manifest piece declared (capped), e.g. command ids or grammar scope names. */
  items?: string[];
  /** Declared configuration defaults for review only; the item stays non-applicable. */
  suggestions?: { key: string; defaultValue: string }[];
  clip?: ContextualClipInput;
  keybinding?: TranslatedKeybinding;
  /** A grammar or file icon theme installed through the editor add-on store when checked. */
  addon?: EditorAddon;
}

export interface CrossEditorImportResult {
  kind: CrossEditorImportKind;
  items: CrossEditorImportItem[];
  error?: string;
  provenance: CrossEditorProvenance;
  notes: string[];
  /** Present for manifest kinds: verbatim identity copied from the source file. */
  extensionIdentity?: CrossEditorExtensionReport["identity"];
  /**
   * Present for manifest kinds: what happens to each piece under the row 1611 executable
   * classes (owner bridge, generated skeleton, blocked). Nothing in it runs.
   */
  executablePlan?: ExecutableTranslationPlan;
  /** Present for manifest kinds: the generated Orvlet extension skeleton, or why there is none. */
  skeleton?: SkeletonResult;
}

export interface CrossEditorImportOptions extends CrossEditorFileProvenanceInput {
  /** Snippet file language, when a snippet declares no scope. */
  language?: string;
  /** Titles of clips the user already has; a converted snippet reusing one is a conflict. */
  existingClipTitles?: readonly string[];
  /** Effective shortcut bindings by command id; a key bound elsewhere is a conflict. */
  effectiveBindings?: Readonly<Partial<Record<ShortcutCommandId, readonly string[]>>>;
}

function manifestItems(
  kind: CrossEditorImportKind,
  report: CrossEditorExtensionReport,
): CrossEditorImportItem[] {
  return report.pieces.map((piece, index) => {
    const declared =
      piece.items && piece.items.length > 0
        ? ` Declared: ${piece.items.slice(0, 8).join(", ")}${piece.items.length > 8 ? ", …" : ""}.`
        : "";
    return {
      id: `${kind}:${index}`,
      label: piece.kind,
      status: piece.status,
      detail: `${piece.detail}${declared}`,
      applicable: false,
      selectedByDefault: false,
      ...(piece.items ? { items: piece.items } : {}),
      ...(piece.suggestions ? { suggestions: piece.suggestions } : {}),
    };
  });
}

function inspectManifest(
  kind: CrossEditorImportKind,
  text: string,
  options: CrossEditorImportOptions,
): CrossEditorImportResult {
  const provenance: CrossEditorProvenance = {
    ...(options.fileLabel ? { fileLabel: options.fileLabel } : {}),
    ...(options.publisher ? { publisher: options.publisher } : {}),
    ...(options.license ? { license: options.license } : {}),
  };
  if (new TextEncoder().encode(text).byteLength > CROSS_EDITOR_FILE_MAX_BYTES)
    return { kind, items: [], error: "The file is larger than 256 KiB.", provenance, notes: [] };
  if (kind === "jetbrains-manifest") {
    const report = inspectJetBrainsPluginXml(text);
    return {
      kind,
      items: manifestItems(kind, report),
      ...(report.error ? { error: report.error } : {}),
      provenance,
      notes: [],
      extensionIdentity: report.identity,
      ...executableParts(kind, text, report),
    };
  }
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok)
    return {
      kind,
      items: [],
      error: "The file is not valid JSON (comments and trailing commas are allowed).",
      provenance,
      notes: [],
    };
  const report =
    kind === "nova-manifest"
      ? inspectNovaExtensionManifest(parsed.value)
      : inspectVsCodeExtensionManifest(parsed.value);
  return {
    kind,
    items: manifestItems(kind, report),
    ...(report.error ? { error: report.error } : {}),
    provenance,
    notes: [],
    extensionIdentity: report.identity,
    ...executableParts(kind === "nova-manifest" ? "nova-manifest" : "vscode-manifest", text, report),
  };
}

function executableParts(
  kind: "vscode-manifest" | "jetbrains-manifest" | "nova-manifest",
  text: string,
  report: CrossEditorExtensionReport,
): Pick<CrossEditorImportResult, "executablePlan" | "skeleton"> {
  if (report.error) return {};
  return {
    executablePlan: planExecutableTranslation(report),
    skeleton: generateOrvletExtensionSkeleton(kind, text),
  };
}


/** One item per converted snippet plus one per refused snippet. Shared by file and Open VSX imports. */
export function snippetImportItems(
  idPrefix: string,
  translation: CrossEditorSnippetsTranslation,
  existingClipTitles: readonly string[] = [],
): CrossEditorImportItem[] {
  const existing = new Set(existingClipTitles.map((title) => title.trim()));
  const items: CrossEditorImportItem[] = translation.clips.map((clip, index) => {
    const conflict = existing.has(clip.title.trim())
      ? `A clip named “${clip.title}” already exists; importing adds a second clip with that name.`
      : undefined;
    return {
      id: `${idPrefix}:${index}`,
      label: clip.title,
      status: "translatable" as const,
      detail: [
        "Becomes an Orvlet editor clip; inserting it never runs it.",
        clip.trigger ? `Trigger ${clip.trigger}.` : undefined,
        clip.language ? `Language ${clip.language}.` : undefined,
      ]
        .filter(Boolean)
        .join(" "),
      applicable: true,
      selectedByDefault: !conflict,
      ...(conflict ? { conflict } : {}),
      clip,
    };
  });
  for (const [index, piece] of translation.report.unsupported.entries()) {
    items.push({
      id: `${idPrefix}:unsupported:${index}`,
      label: piece.kind,
      status: piece.status,
      detail: piece.detail,
      applicable: false,
      selectedByDefault: false,
    });
  }
  return items;
}

/**
 * One item per keybinding report piece; translatable pieces carry their binding and a conflict
 * note when the key is already bound elsewhere or repeated. Shared by every keybinding source.
 */
export function keybindingImportItems(
  idPrefix: string,
  translation: CrossEditorKeybindingsTranslation,
  effectiveBindings: CrossEditorImportOptions["effectiveBindings"] = {},
): CrossEditorImportItem[] {
  const ownerByBinding = new Map<string, ShortcutCommandId>();
  for (const [commandId, bindings] of Object.entries(effectiveBindings ?? {})) {
    for (const binding of bindings ?? []) ownerByBinding.set(binding, commandId as ShortcutCommandId);
  }
  const seenInFile = new Set<string>();
  // Pieces and bindings are both in file order; translatable pieces consume bindings in order.
  const pendingBindings = [...translation.bindings];
  return translation.report.pieces.map((piece, index) => {
    const keybinding = piece.status === "translatable" ? pendingBindings.shift() : undefined;
    if (!keybinding) {
      return {
        id: `${idPrefix}:${index}`,
        label: piece.kind,
        status: piece.status,
        detail: piece.detail,
        applicable: false,
        selectedByDefault: false,
      };
    }
    const owner = ownerByBinding.get(keybinding.binding);
    const conflict =
      owner && owner !== keybinding.commandId
        ? `${keybinding.binding} is already bound to ${owner}; applying replaces that binding.`
        : seenInFile.has(keybinding.binding)
          ? `${keybinding.binding} is bound more than once in this file.`
          : owner === keybinding.commandId
            ? `${keybinding.binding} is already bound to ${keybinding.commandId}; applying changes nothing.`
            : undefined;
    seenInFile.add(keybinding.binding);
    return {
      id: `${idPrefix}:${index}`,
      label: `${keybinding.fromCommand} → ${keybinding.commandId}`,
      status: piece.status,
      detail: piece.detail,
      applicable: true,
      selectedByDefault: !conflict,
      ...(conflict ? { conflict } : {}),
      keybinding,
    };
  });
}

/**
 * Runs one cross-editor import over a file the user picked. Every snippet, keybinding entry and
 * manifest piece yields exactly one item; nothing is dropped silently and nothing is applied.
 */
export function runCrossEditorImport(
  kind: CrossEditorImportKind,
  text: string,
  options: CrossEditorImportOptions = {},
): CrossEditorImportResult {
  if (kind === "vscode-snippets") {
    const translation = translateVsCodeSnippetsFile(text, options);
    return {
      kind,
      items: snippetImportItems(kind, translation, options.existingClipTitles),
      ...(translation.error ? { error: translation.error } : {}),
      provenance: translation.report.provenance,
      notes: translation.report.notes,
    };
  }
  if (kind === "vscode-keybindings" || kind === "jetbrains-keymap") {
    const translation =
      kind === "jetbrains-keymap"
        ? translateJetBrainsKeymapFile(text, options)
        : translateVsCodeKeybindingsFile(text, options);
    const notes = translation.report.ignoredPlatformVariants.length
      ? [`Ignored platform-specific variants: ${translation.report.ignoredPlatformVariants.join(", ")}.`]
      : [];
    if ("parent" in translation && translation.parent)
      notes.push(
        `The keymap is based on “${translation.parent}”; only the shortcuts written in this file are read, and inherited ones are not.`,
      );
    return {
      kind,
      items: keybindingImportItems(kind, translation, options.effectiveBindings),
      ...(translation.error ? { error: translation.error } : {}),
      provenance: translation.report.provenance,
      notes,
    };
  }
  if (kind === "open-vsx-package")
    return {
      kind,
      items: [],
      error: "Open VSX packages are reviewed from the Open VSX search, not from a local file.",
      provenance: {},
      notes: [],
    };
  return inspectManifest(kind, text, options);
}
