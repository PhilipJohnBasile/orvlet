// File kinds and status labels of the Import from another editor panel
// (specs/cross-editor-compatibility.md, "Import surface").
import type { CrossEditorImportItem, CrossEditorImportKind } from "@orvlet/shared/cross-editor-import";

export const KIND_OPTIONS: { kind: CrossEditorImportKind; label: string; hint: string }[] = [
  {
    kind: "vscode-snippets",
    label: "VS Code / Cursor snippets (.json)",
    hint: "Becomes Orvlet clips. Inserting a clip never runs it.",
  },
  {
    kind: "vscode-keybindings",
    label: "VS Code / Cursor keybindings (.json)",
    hint: "Only commands with an Orvlet equivalent become shortcuts; the rest are listed.",
  },
  {
    kind: "jetbrains-keymap",
    label: "JetBrains keymap (.xml)",
    hint: "Only actions with an Orvlet equivalent become shortcuts; the rest are listed. Inherited shortcuts are not read.",
  },
  {
    kind: "vscode-manifest",
    label: "VS Code / Cursor extension (package.json)",
    hint: "Report, plus an optional Orvlet extension skeleton for its commands. Extension code is never run or installed.",
  },
  {
    kind: "jetbrains-manifest",
    label: "JetBrains plugin (plugin.xml)",
    hint: "Report, plus an optional Orvlet extension skeleton for its actions. Plugin code is never run or installed.",
  },
  {
    kind: "nova-manifest",
    label: "Nova extension (extension.json)",
    hint: "Report, plus an optional Orvlet extension skeleton for its commands. Extension code is never run or installed.",
  },
];

export const STATUS_LABELS: Record<CrossEditorImportItem["status"], string> = {
  "usable-now": "Usable now",
  translatable: "Can import",
  "metadata-only": "Listed only",
  unsupported: "Not imported",
};
