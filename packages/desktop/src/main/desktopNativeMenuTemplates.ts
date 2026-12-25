// Native menu templates for the edges in specs/native-desktop-edges.md: the Edit menu, Help ▸
// Troubleshooting, the text/link/image context menu, the Dock menu and the menu bar extra. Pure:
// every side effect is an injected callback, so the templates are unit tested without Electron.
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";
import {
  desktopMenuMessageIds,
  type DesktopMenuMessageId,
  type ShortcutCommandId,
} from "@orvlet/shared";
import { isAllowedExternalOpenUrl } from "./desktopRendererSecurityPolicy.js";
export {
  buildDockMenuTemplate,
  buildMenuBarTemplate,
  menuBarTitleFor,
  mergeWindowTaskMenuSummaries,
  QUICK_ENTRY_MENU_LABEL,
  START_MEETING_TRANSCRIPT_LABEL,
  STOP_MEETING_TRANSCRIPT_LABEL,
  TASK_MENU_SECTION_LIMIT,
  type MergedTaskMenuSummary,
  type TaskMenuTarget,
} from "./desktopTaskMenuTemplates.js";

type Item = MenuItemConstructorOptions;
type Label = (id: DesktopMenuMessageId) => string;
type WindowShortcutItem = (
  labelId: DesktopMenuMessageId,
  commandId: ShortcutCommandId,
  fallbackAccelerator: string | undefined,
) => Item;

const separator: Item = { type: "separator" };

/** Edit menu (section 1). Roles where Electron has them; Find runs the window commands. */
export function buildEditMenuSubmenu(input: {
  label: Label;
  windowShortcutItem: WindowShortcutItem;
  /**
   * The app session's spell checker. Electron's `toggleSpellChecker` role reads its state from the
   * focused window when the menu is built (none at startup), so the checkbox is bound directly.
   */
  spellCheck: { enabled: boolean; setEnabled: (enabled: boolean) => void };
}): Item[] {
  const { label } = input;
  return [
    { label: label(desktopMenuMessageIds.editUndo), role: "undo" },
    { label: label(desktopMenuMessageIds.editRedo), role: "redo" },
    separator,
    { label: label(desktopMenuMessageIds.editCut), role: "cut" },
    { label: label(desktopMenuMessageIds.editCopy), role: "copy" },
    { label: label(desktopMenuMessageIds.editPaste), role: "paste" },
    { label: label(desktopMenuMessageIds.editPasteAndMatchStyle), role: "pasteAndMatchStyle" },
    { label: label(desktopMenuMessageIds.editDelete), role: "delete" }, input.windowShortcutItem(desktopMenuMessageIds.editRestoreClearedDraft, "restoreClearedDraft", undefined),
    { label: label(desktopMenuMessageIds.editSelectAll), role: "selectAll" },
    separator,
    {
      label: label(desktopMenuMessageIds.editFind),
      submenu: [
        input.windowShortcutItem(desktopMenuMessageIds.editFindEllipsis, "findInTask", "CmdOrCtrl+F"),
        // No cross-platform default: the caller supplies macOS's ⌘G / ⇧⌘G (MACOS_MENU_DEFAULT_BINDINGS).
        input.windowShortcutItem(desktopMenuMessageIds.editFindNext, "findNext", undefined),
        input.windowShortcutItem(desktopMenuMessageIds.editFindPrevious, "findPrevious", undefined),
      ],
    },
    {
      label: label(desktopMenuMessageIds.editSpellingAndGrammar),
      submenu: [
        {
          label: label(desktopMenuMessageIds.editCheckSpellingWhileTyping),
          type: "checkbox",
          checked: input.spellCheck.enabled,
          click: (menuItem) => input.spellCheck.setEnabled(menuItem.checked),
        },
      ],
    },
    {
      label: label(desktopMenuMessageIds.editSubstitutions),
      submenu: [
        { label: label(desktopMenuMessageIds.editShowSubstitutions), role: "showSubstitutions" },
        separator,
        { label: label(desktopMenuMessageIds.editSmartQuotes), role: "toggleSmartQuotes" },
        { label: label(desktopMenuMessageIds.editSmartDashes), role: "toggleSmartDashes" },
        { label: label(desktopMenuMessageIds.editTextReplacement), role: "toggleTextReplacement" },
      ],
    },
    {
      label: label(desktopMenuMessageIds.editSpeech),
      submenu: [
        { label: label(desktopMenuMessageIds.editStartSpeaking), role: "startSpeaking" },
        { label: label(desktopMenuMessageIds.editStopSpeaking), role: "stopSpeaking" },
      ],
    },
  ];
}

export type TroubleshootingCommand =
  | "showLogsFolder"
  | "generateDiagnosticReport"
  | "toggleGpuAcceleration"
  | "clearCacheAndRestart" | "restartInSafeMode" | "restartNormally";

/** Help ▸ Troubleshooting (section 3). The GPU label follows the current setting. */
export function buildTroubleshootingSubmenu(input: {
  label: Label;
  gpuAccelerationEnabled: boolean;
  safeModeActive?: boolean; // specs/safe-mode.md: offer to leave safe mode instead
  /** Row 3170: opens the triage draft in the window. */
  triageProblem?: () => void;
  run: (command: TroubleshootingCommand) => void;
}): Item {
  const { label } = input;
  return {
    label: label(desktopMenuMessageIds.helpTroubleshooting),
    submenu: [
      {
        label: label(desktopMenuMessageIds.helpShowLogs),
        click: () => input.run("showLogsFolder"),
      },
      {
        label: label(desktopMenuMessageIds.helpDiagnosticReport),
        click: () => input.run("generateDiagnosticReport"),
      },
      ...(input.triageProblem ? [{ label: label(desktopMenuMessageIds.helpTriageProblem), click: input.triageProblem }] : []),
      separator,
      { label: label(input.gpuAccelerationEnabled ? desktopMenuMessageIds.helpDisableGpu : desktopMenuMessageIds.helpEnableGpu), click: () => input.run("toggleGpuAcceleration") },
      { label: label(desktopMenuMessageIds.helpClearCache), click: () => input.run("clearCacheAndRestart") },
      separator, input.safeModeActive ? { label: label(desktopMenuMessageIds.helpRestartNormally), click: () => input.run("restartNormally") } : { label: label(desktopMenuMessageIds.helpRestartSafeMode), click: () => input.run("restartInSafeMode") },
    ],
  };
}

/** The role items of the Window menu. */
export function buildWindowMenuRoleItems(input: { label: Label; platform?: NodeJS.Platform }): Item[] {
  const { label } = input;
  // Zoom and Bring All to Front are macOS window roles; Linux has no counterpart for them.
  if ((input.platform ?? process.platform) !== "darwin") {
    return [{ label: label(desktopMenuMessageIds.windowMinimize), role: "minimize" }];
  }
  return [
    { label: label(desktopMenuMessageIds.windowMinimize), role: "minimize" },
    { label: label(desktopMenuMessageIds.windowZoom), role: "zoom" },
    separator,
    { label: label(desktopMenuMessageIds.windowBringAllToFront), role: "front" },
  ];
}

const MAX_SPELLING_SUGGESTIONS = 5;
const MAX_LOOK_UP_CHARS = 24;

export function isOpenableLink(url: string): boolean {
  return isAllowedExternalOpenUrl(url);
}

/** "Look Up “…”" text: one line, at most 24 characters with an ellipsis. */
export function formatLookUpText(selection: string): string {
  const oneLine = selection.replace(/\s+/gu, " ").trim();
  return oneLine.length <= MAX_LOOK_UP_CHARS
    ? oneLine
    : `${oneLine.slice(0, MAX_LOOK_UP_CHARS - 1).trimEnd()}…`;
}

export interface TextContextMenuActions {
  replaceMisspelling(suggestion: string): void;
  learnSpelling(word: string): void;
  lookUp(): void;
  openLink(url: string): void;
  copyLink(url: string): void;
  copyImage(): void;
  saveImage(): void;
}

export type TextContextMenuParams = Pick<
  ContextMenuParams,
  | "isEditable"
  | "selectionText"
  | "misspelledWord"
  | "dictionarySuggestions"
  | "linkURL"
  | "mediaType"
  | "srcURL"
  | "hasImageContents"
> & { editFlags: ContextMenuParams["editFlags"] };

function joinGroups(groups: Item[][]): Item[] {
  const nonEmpty = groups.filter((group) => group.length > 0);
  return nonEmpty.flatMap((group, index) => (index === 0 ? group : [separator, ...group]));
}

/** Context menu of an Orvlet window (section 2). Returns [] when nothing applies. */
export function buildTextContextMenuTemplate(
  params: TextContextMenuParams,
  input: { label: Label; actions: TextContextMenuActions; platform?: NodeJS.Platform },
): Item[] {
  const { label, actions } = input;
  // Look Up (the dictionary panel) and the Services menu exist only on macOS.
  const macOS = (input.platform ?? process.platform) === "darwin";
  const selection = params.selectionText.trim();
  const misspelled = params.isEditable ? params.misspelledWord.trim() : "";

  const spelling: Item[] = [];
  if (misspelled) {
    const suggestions = params.dictionarySuggestions
      .filter((suggestion) => suggestion.trim().length > 0)
      .slice(0, MAX_SPELLING_SUGGESTIONS);
    if (suggestions.length === 0) {
      spelling.push({ label: label(desktopMenuMessageIds.contextNoGuesses), enabled: false });
    }
    for (const suggestion of suggestions) {
      spelling.push({ label: suggestion, click: () => actions.replaceMisspelling(suggestion) });
    }
    spelling.push({
      label: label(desktopMenuMessageIds.contextLearnSpelling),
      click: () => actions.learnSpelling(misspelled),
    });
  }

  const lookUp: Item[] =
    selection && macOS
      ? [
          {
            label: label(desktopMenuMessageIds.contextLookUp).replace(
              "{text}",
              formatLookUpText(selection),
            ),
            click: () => actions.lookUp(),
          },
        ]
      : [];

  const link: Item[] = [];
  const linkUrl = params.linkURL.trim();
  if (linkUrl) {
    if (isOpenableLink(linkUrl)) {
      link.push({ label: label(desktopMenuMessageIds.contextOpenLink), click: () => actions.openLink(linkUrl) });
    }
    link.push({ label: label(desktopMenuMessageIds.contextCopyLink), click: () => actions.copyLink(linkUrl) });
  }

  const image: Item[] =
    params.mediaType === "image" && params.srcURL.trim()
      ? [
          {
            label: label(desktopMenuMessageIds.contextCopyImage),
            enabled: params.hasImageContents !== false,
            click: () => actions.copyImage(),
          },
          { label: label(desktopMenuMessageIds.contextSaveImageAs), click: () => actions.saveImage() },
        ]
      : [];

  const flags = params.editFlags;
  const editing: Item[] = params.isEditable
    ? [
        { label: label(desktopMenuMessageIds.editUndo), role: "undo", enabled: flags.canUndo },
        { label: label(desktopMenuMessageIds.editRedo), role: "redo", enabled: flags.canRedo },
        separator,
        { label: label(desktopMenuMessageIds.editCut), role: "cut", enabled: flags.canCut },
        { label: label(desktopMenuMessageIds.editCopy), role: "copy", enabled: flags.canCopy },
        { label: label(desktopMenuMessageIds.editPaste), role: "paste", enabled: flags.canPaste },
        {
          label: label(desktopMenuMessageIds.editPasteAndMatchStyle),
          role: "pasteAndMatchStyle",
          enabled: flags.canPaste,
        },
        { label: label(desktopMenuMessageIds.editDelete), role: "delete", enabled: flags.canDelete },
        separator,
        {
          label: label(desktopMenuMessageIds.editSelectAll),
          role: "selectAll",
          enabled: flags.canSelectAll,
        },
      ]
    : selection
      ? [{ label: label(desktopMenuMessageIds.editCopy), role: "copy", enabled: flags.canCopy }]
      : [];

  const services: Item[] =
    selection && macOS
      ? [{ label: label(desktopMenuMessageIds.appServices), role: "services" }]
      : [];

  return joinGroups([spelling, lookUp, link, image, editing, services]);
}
