/**
 * Review of one Open VSX package's declarative contributions (specs/cross-editor-compatibility.md,
 * "Open VSX declarative add-ons"). Pure: turns the files the Local Host read into one per-item
 * list in the import panel's shape — snippets → clips, keybindings → shortcut bindings, grammars →
 * syntax add-ons, icon themes → file icon add-ons — each with status, detail and conflicts, and
 * the registry license carried as provenance. Stores, applies, fetches and runs nothing.
 */
import { translateVsCodeSnippetsFile } from "./cross-editor-addons.js";
import {
  keybindingImportItems,
  snippetImportItems,
  type CrossEditorImportItem,
  type CrossEditorImportOptions,
  type CrossEditorImportResult,
} from "./cross-editor-import.js";
import { buildVsCodeIconTheme, planVsCodeIconThemeAssets } from "./cross-editor-icon-themes.js";
import { readDeclaredLanguages, translateVsCodeGrammarContributions } from "./cross-editor-grammars.js";
import { translateVsCodeKeybindings } from "./cross-editor-keybindings.js";
import type { CrossEditorPiece } from "./cross-editor-translation.js";
import type { EditorAddon, EditorAddonProvenance } from "./editor-addons.js";
import type { OpenVsxAddonPackage } from "./open-vsx.js";

export interface OpenVsxReviewOptions extends CrossEditorImportOptions {
  /** Ids of editor add-ons already installed; reinstalling one replaces it (flagged). */
  installedAddonIds?: readonly string[];
  /** File extensions (with dot) a bundled Tree-sitter grammar already highlights. */
  treeSitterExtensions?: readonly string[];
}

function pieceItem(id: string, piece: CrossEditorPiece): CrossEditorImportItem {
  return {
    id,
    label: piece.kind,
    status: piece.status,
    detail: piece.count !== undefined ? `${piece.detail} (${piece.count})` : piece.detail,
    applicable: false,
    selectedByDefault: false,
    ...(piece.items ? { items: piece.items } : {}),
  };
}

function addonItem(
  id: string,
  piece: CrossEditorPiece,
  addon: EditorAddon,
  options: OpenVsxReviewOptions,
): CrossEditorImportItem {
  const installed = new Set(options.installedAddonIds ?? []);
  const notes: string[] = [];
  if (installed.has(addon.id)) notes.push("This add-on is already installed; installing again replaces it.");
  if (addon.kind === "grammar") {
    const covered = new Set((options.treeSitterExtensions ?? []).map((extension) => extension.toLowerCase()));
    const shadowed = addon.extensions.filter((extension) => covered.has(extension));
    if (shadowed.length > 0)
      notes.push(`Orvlet's bundled grammar keeps highlighting ${shadowed.join(", ")}; this grammar is used only for its other files.`);
  }
  const conflict = notes.length > 0 ? notes.join(" ") : undefined;
  return {
    id,
    label: addon.kind === "grammar" ? `${addon.label} grammar (${addon.scopeName})` : `${addon.label} file icons`,
    status: piece.status,
    detail: piece.detail,
    applicable: true,
    selectedByDefault: !installed.has(addon.id),
    ...(conflict ? { conflict } : {}),
    addon,
  };
}

/**
 * Builds the review list for one package. Every declared snippet file, keybinding, grammar,
 * language and icon theme yields at least one item; skipped files and unread kinds are listed.
 */
export function reviewOpenVsxAddonPackage(
  pkg: OpenVsxAddonPackage,
  options: OpenVsxReviewOptions = {},
): CrossEditorImportResult {
  const packageId = `${pkg.detail.namespace}.${pkg.detail.name}`;
  const license = pkg.detail.license;
  const provenance: EditorAddonProvenance = {
    source: "open-vsx",
    packageId,
    version: pkg.detail.version,
    publisher: pkg.detail.namespace,
    ...(license ? { license } : {}),
  };
  const fileProvenance = { publisher: pkg.detail.namespace, ...(license ? { license } : {}) };
  const items: CrossEditorImportItem[] = [];
  const notes: string[] = [];

  for (const [index, file] of pkg.snippets.entries()) {
    const fileLabel = file.entryPath.split("/").pop() ?? file.entryPath;
    if (file.text === undefined) {
      items.push(pieceItem(`snippets:${index}`, { kind: `snippets ${fileLabel}`, status: "unsupported", detail: file.skipReason ?? "Not read." }));
      continue;
    }
    const translation = translateVsCodeSnippetsFile(file.text, {
      ...fileProvenance,
      fileLabel,
      ...(file.language ? { language: file.language } : {}),
    });
    if (translation.error) {
      items.push(pieceItem(`snippets:${index}`, { kind: `snippets ${fileLabel}`, status: "unsupported", detail: translation.error }));
      continue;
    }
    if (file.otherLanguages && file.otherLanguages.length > 0)
      notes.push(
        `${fileLabel} is also declared for ${file.otherLanguages.join(", ")}; an Orvlet clip carries one language, so its clips use ${file.language ?? "no language"}.`,
      );
    items.push(...snippetImportItems(`snippets:${index}`, translation, options.existingClipTitles));
  }

  if (pkg.keybindings.length > 0) {
    const translation = translateVsCodeKeybindings(pkg.keybindings, { ...fileProvenance, fileLabel: "package.json" });
    items.push(...keybindingImportItems("keybindings", translation, options.effectiveBindings));
    if (translation.report.ignoredPlatformVariants.length > 0)
      notes.push(`Ignored platform-specific key variants: ${translation.report.ignoredPlatformVariants.length}.`);
  }

  const languages = readDeclaredLanguages({ contributes: { languages: pkg.languages } });
  if (pkg.grammars.length > 0 || languages.length > 0) {
    const translation = translateVsCodeGrammarContributions({
      languages,
      grammars: pkg.grammars.map((grammar) => ({
        ...(grammar.language ? { language: grammar.language } : {}),
        ...(grammar.scopeName ? { scopeName: grammar.scopeName } : {}),
        path: grammar.entryPath,
        ...(grammar.injectTo ? { injectTo: grammar.injectTo } : {}),
        ...(grammar.embeddedLanguages ? { embeddedLanguages: true } : {}),
        ...(grammar.text !== undefined ? { text: grammar.text } : {}),
        ...(grammar.skipReason ? { skipReason: grammar.skipReason } : {}),
      })),
      provenance,
    });
    const pending = [...translation.addons];
    for (const [index, piece] of translation.pieces.entries()) {
      const addon = piece.status === "translatable" ? pending.shift() : undefined;
      items.push(addon ? addonItem(`grammars:${index}`, piece, addon, options) : pieceItem(`grammars:${index}`, piece));
    }
  }

  for (const [index, file] of pkg.iconThemes.entries()) {
    const plan = planVsCodeIconThemeAssets(file.text, file.entryPath);
    const built = buildVsCodeIconTheme({
      id: `${packageId}:${file.id}`,
      label: file.label,
      plan,
      images: new Map(Object.entries(file.images)),
      provenance: { ...provenance, fileLabel: file.entryPath.split("/").pop() ?? file.entryPath },
    });
    if (!built.addon) {
      items.push(pieceItem(`icons:${index}`, { kind: `icon theme ${file.label}`, status: "unsupported", detail: built.error ?? "Not read." }));
    }
    for (const [pieceIndex, piece] of built.pieces.entries()) {
      items.push(
        built.addon && pieceIndex === 0 && piece.status === "translatable"
          ? addonItem(`icons:${index}`, piece, built.addon, options)
          : pieceItem(`icons:${index}:${pieceIndex}`, piece),
      );
    }
  }

  for (const [index, theme] of pkg.themes.entries()) {
    items.push({
      id: `themes:${index}`,
      label: `color theme ${theme.label}`,
      status: "translatable",
      detail: "Color themes are reviewed in Settings → Appearance → Color theme → Find on Open VSX, where Apply theme is the only step that changes colors.",
      applicable: false,
      selectedByDefault: false,
    });
  }
  for (const [index, skipped] of pkg.skipped.entries()) {
    items.push(pieceItem(`skipped:${index}`, { kind: skipped.label, status: "unsupported", detail: skipped.reason }));
  }
  if (pkg.notRead.length > 0) {
    items.push({
      id: "not-read",
      label: "Not read",
      status: "unsupported",
      detail: `Never extracted or run: ${pkg.notRead.join(", ")}. Orvlet reads only declarative files from this package.`,
      applicable: false,
      selectedByDefault: false,
      items: pkg.notRead,
    });
  }
  if (items.length === 0) notes.push("This package declares nothing Orvlet reads.");
  return {
    kind: "open-vsx-package",
    items,
    provenance: {
      sourceName: pkg.detail.displayName ?? packageId,
      publisher: pkg.detail.namespace,
      fileLabel: `Open VSX ${packageId} v${pkg.detail.version}`,
      ...(license ? { license } : {}),
    },
    notes,
  };
}
