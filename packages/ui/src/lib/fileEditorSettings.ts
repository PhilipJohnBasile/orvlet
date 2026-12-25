// Settings → Appearance → File editor (specs/file-editor.md): per-window preferences kept in the
// renderer's local storage, like the code preview settings. Unknown or invalid values fall back to
// the defaults; nothing else is reset.
import { editorCompletionModelOverrideSchema, type EditorCompletionModelOverride } from "@orvlet/shared";
import { create } from "zustand";
import { readSafeLocalStorage, writeSafeLocalStorage } from "@/lib/browserEnvironment.js";

export interface FileEditorSettings {
  /** Automatic previews: a finished task opens its document, spreadsheet, deck or PDF (default on; row 1796). */
  autoPreviewGeneratedFiles: boolean;
  /** Writes the draft after a pause in typing (default on); off shows Save and Cancel (row 1913). */
  autoSave: boolean;
  vimMode: boolean;
  softWrap: boolean;
  wrapToIndent: boolean;
  /** Extra columns for continuation rows of wrapped lines: 0, 2, 4 or 8. */
  hangingIndent: 0 | 2 | 4 | 8;
  /** Indentation used when the editor indents: the file's own (auto), tabs, or 2, 4 or 8 spaces (row 2684). */
  indentStyle: IndentStyleSetting;
  /** Render subtle whitespace markers and trailing whitespace highlights (specs/file-editor.md). */
  showWhitespace: boolean;
  showGitChanges: boolean;
  showBlame: boolean;
  /** Language servers through the Local Host (specs/file-editor.md, "Language intelligence"). */
  languageServers: boolean;
  /** Overview column at the editor's right edge ("Minimap"). */
  showMinimap: boolean;
  /** AI completions as ghost text (specs/inline-tab-completion.md); off by default. */
  aiCompletions: boolean;
  completionModel: EditorCompletionModelOverride | null;
  /** Pause after the last keystroke before a completion request, 0–2,000 ms. */
  completionDelayMs: number;
  multilineCompletions: boolean;
  /** Edits of the lines around the cursor (specs/edit-suggestions.md); needs AI completions; off by default. */
  editSuggestions: boolean;
  fimFormat: FimFormatSetting;
  /** Ambiguous pre-split provider ids; retained for inline completion compatibility only. */
  completionConsentProviderIds: string[];
  /** Cursor-context consent from the inline completion prompt; it does not allow project-wide Edit Flow requests. */
  inlineCompletionConsentProviderIds: string[];
  /** Providers explicitly approved to receive multi-file Edit Flow project diffs. */
  editFlowConsentProviderIds: string[];
}

export type IndentStyleSetting = "auto" | "tab" | "2" | "4" | "8";
const INDENT_STYLES: readonly IndentStyleSetting[] = ["auto", "tab", "2", "4", "8"];

/** The indent string for a setting; `detected` is the file's own unit, used for `auto`. */
export function indentUnitForSetting(style: IndentStyleSetting, detected: string): string {
  if (style === "auto") return detected;
  return style === "tab" ? "\t" : " ".repeat(Number(style));
}

export type FimFormatSetting = "auto" | "qwen" | "deepseek" | "starcoder" | "off";
const FIM_FORMATS: readonly FimFormatSetting[] = ["auto", "qwen", "deepseek", "starcoder", "off"];
export const COMPLETION_DELAY_MIN_MS = 0;
export const COMPLETION_DELAY_MAX_MS = 2_000;

export const DEFAULT_FILE_EDITOR_SETTINGS: FileEditorSettings = {
  autoPreviewGeneratedFiles: true,
  autoSave: true,
  vimMode: false,
  softWrap: false,
  wrapToIndent: true,
  hangingIndent: 2,
  indentStyle: "auto",
  showWhitespace: false,
  showGitChanges: true,
  showBlame: false,
  languageServers: true,
  showMinimap: false,
  aiCompletions: false,
  completionModel: null,
  completionDelayMs: 30,
  multilineCompletions: true,
  editSuggestions: false,
  fimFormat: "auto",
  completionConsentProviderIds: [],
  inlineCompletionConsentProviderIds: [],
  editFlowConsentProviderIds: [],
};

const STORAGE_KEY = "orvlet-file-editor-settings";

export function normalizeFileEditorSettings(value: unknown): FileEditorSettings {
  const input =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const flag = (key: keyof FileEditorSettings): boolean =>
    typeof input[key] === "boolean"
      ? (input[key] as boolean)
      : (DEFAULT_FILE_EDITOR_SETTINGS[key] as boolean);
  const hanging = input.hangingIndent;
  const model = editorCompletionModelOverrideSchema.safeParse(input.completionModel);
  return {
    autoPreviewGeneratedFiles: flag("autoPreviewGeneratedFiles"),
    autoSave: flag("autoSave"),
    vimMode: flag("vimMode"),
    softWrap: flag("softWrap"),
    wrapToIndent: flag("wrapToIndent"),
    hangingIndent:
      hanging === 0 || hanging === 2 || hanging === 4 || hanging === 8
        ? hanging
        : DEFAULT_FILE_EDITOR_SETTINGS.hangingIndent,
    indentStyle: INDENT_STYLES.includes(input.indentStyle as IndentStyleSetting)
      ? (input.indentStyle as IndentStyleSetting)
      : DEFAULT_FILE_EDITOR_SETTINGS.indentStyle,
    showWhitespace: flag("showWhitespace"),
    showGitChanges: flag("showGitChanges"),
    showBlame: flag("showBlame"),
    languageServers: flag("languageServers"),
    showMinimap: flag("showMinimap"),
    aiCompletions: flag("aiCompletions"),
    completionModel: model.success && model.data.providerId.trim() && model.data.modelId.trim()
      ? model.data
      : null,
    completionDelayMs:
      typeof input.completionDelayMs === "number" && Number.isFinite(input.completionDelayMs)
        ? Math.round(
            Math.min(
              COMPLETION_DELAY_MAX_MS,
              Math.max(COMPLETION_DELAY_MIN_MS, input.completionDelayMs),
            ),
          )
        : DEFAULT_FILE_EDITOR_SETTINGS.completionDelayMs,
    multilineCompletions: flag("multilineCompletions"),
    editSuggestions: flag("editSuggestions"),
    fimFormat: FIM_FORMATS.includes(input.fimFormat as FimFormatSetting)
      ? (input.fimFormat as FimFormatSetting)
      : DEFAULT_FILE_EDITOR_SETTINGS.fimFormat,
    completionConsentProviderIds: Array.isArray(input.completionConsentProviderIds)
      ? input.completionConsentProviderIds
          .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)
          .slice(0, 50)
      : [],
    inlineCompletionConsentProviderIds: Array.isArray(input.inlineCompletionConsentProviderIds)
      ? input.inlineCompletionConsentProviderIds
          .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)
          .slice(0, 50)
      : [],
    editFlowConsentProviderIds: Array.isArray(input.editFlowConsentProviderIds)
      ? input.editFlowConsentProviderIds
          .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200)
          .slice(0, 50)
      : [],
  };
}

function load(): FileEditorSettings {
  try {
    const raw = readSafeLocalStorage(STORAGE_KEY);
    return raw ? normalizeFileEditorSettings(JSON.parse(raw)) : DEFAULT_FILE_EDITOR_SETTINGS;
  } catch {
    return DEFAULT_FILE_EDITOR_SETTINGS;
  }
}

interface FileEditorSettingsState {
  settings: FileEditorSettings;
  update(patch: Partial<FileEditorSettings>): void;
}

export const useFileEditorSettings = create<FileEditorSettingsState>()((set, get) => ({
  settings: load(),
  update(patch) {
    const previous = get().settings;
    const settings = normalizeFileEditorSettings({ ...previous, ...patch });
    if (previous.completionModel?.providerId === settings.completionModel?.providerId &&
        previous.completionModel?.modelId === settings.completionModel?.modelId) {
      settings.completionModel = previous.completionModel;
    }
    writeSafeLocalStorage(STORAGE_KEY, JSON.stringify(settings));
    set({ settings });
  },
}));
