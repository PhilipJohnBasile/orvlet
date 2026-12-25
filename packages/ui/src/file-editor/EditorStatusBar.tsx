// Compact 24px editor status bar (specs/file-editor.md, "Compact toolbar and status bar").
// Uses container queries so narrow side panes (down to 240px) never overflow horizontally.
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ListTreeIcon,
  ShieldAlertIcon,
  WrapTextIcon,
} from "lucide-react";
import { CompletionModelChip } from "./CompletionModelChip.js";
import type { CompletionStatus } from "./useGhostTextAttachment.js";
import { cn } from "@/components/lib/utils.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import type { LineEnding } from "@/lib/fileEditor.js";
import type { IndentStyleSetting } from "@/lib/fileEditorSettings.js";
import type { DiagnosticSummary } from "./codemirror/lsp/diagnostics.js";

export interface EditorCursorInfo {
  line: number;
  column: number;
  selectedChars: number;
  selectedLines: number;
  cursorCount: number;
}

export const INITIAL_EDITOR_CURSOR: EditorCursorInfo = {
  line: 1,
  column: 1,
  selectedChars: 0,
  selectedLines: 0,
  cursorCount: 1,
};

const INDENT_OPTIONS: ReadonlyArray<readonly [IndentStyleSetting, string]> = [
  ["auto", "Auto (match file)"],
  ["tab", "Tabs"],
  ["2", "2 spaces"],
  ["4", "4 spaces"],
  ["8", "8 spaces"],
];

function formatIndentLabel(indentStyle: IndentStyleSetting, indentUnit: string): string {
  const base = indentUnit === "\t" ? "Tabs" : `Spaces: ${indentUnit.length}`;
  return indentStyle === "auto" ? `${base}` : base;
}

function formatCursorLabel(cursor: EditorCursorInfo): string {
  const pos = `Ln ${cursor.line}, Col ${cursor.column}`;
  if (cursor.cursorCount > 1) return `${pos} (${cursor.cursorCount} cursors)`;
  if (cursor.selectedChars > 0) {
    return cursor.selectedLines > 1
      ? `${pos} (${cursor.selectedLines} lines, ${cursor.selectedChars} sel)`
      : `${pos} (${cursor.selectedChars} sel)`;
  }
  return pos;
}

const STATUS_BUTTON_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-sm tabular-nums text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring";

export function EditorStatusBar({
  cursor,
  completionStatus,
  diagnostics,
  lspConnected,
  untrustedDismissed,
  onTrustFolder,
  lineEnding,
  indentStyle,
  indentUnit,
  softWrap,
  showWhitespace,
  languageLabel,
  onOpenGoToLine,
  onOpenSymbols,
  onOpenProblems,
  onNextProblem,
  onPreviousProblem,
  onToggleLineEnding,
  onChangeIndentStyle,
  onToggleSoftWrap,
  onToggleShowWhitespace,
}: {
  cursor: EditorCursorInfo;
  completionStatus?: CompletionStatus | null;
  diagnostics: DiagnosticSummary;
  lspConnected: boolean;
  untrustedDismissed?: boolean;
  onTrustFolder?: () => void;
  lineEnding: LineEnding;
  indentStyle: IndentStyleSetting;
  indentUnit: string;
  softWrap: boolean;
  showWhitespace: boolean;
  languageLabel: string;
  onOpenGoToLine: () => void;
  onOpenSymbols: () => void;
  onOpenProblems: () => void;
  onNextProblem: () => void;
  onPreviousProblem: () => void;
  onToggleLineEnding: () => void;
  onChangeIndentStyle: (style: IndentStyleSetting) => void;
  onToggleSoftWrap: () => void;
  onToggleShowWhitespace: () => void;
}) {
  const showDiagnostics = lspConnected || diagnostics.total > 0;
  const cursorLabel = formatCursorLabel(cursor);

  return (
    <div
      className="@container/editor-statusbar flex h-7 min-w-0 shrink-0 items-center justify-between gap-2 overflow-hidden border-t border-border/50 bg-panel/45 px-2 text-ui-sm text-foreground-subtle"
      role="region"
      aria-label="Editor status"
      data-testid="file-editor-statusbar"
    >
      <div className="flex min-w-0 items-center gap-1 overflow-hidden">
        {completionStatus !== undefined && <CompletionModelChip status={completionStatus} />}
        {showDiagnostics ? (
          <div className="flex shrink-0 items-center gap-0.5" data-testid="file-editor-diagnostics-summary">
            <button
              type="button"
              className={cn(
                STATUS_BUTTON_CLASS,
                diagnostics.errors > 0
                  ? "text-destructive"
                  : diagnostics.warnings > 0
                    ? "text-warning"
                    : "text-foreground-subtle",
              )}
              onClick={onOpenProblems}
              title="Open problems panel (⇧⌘M)"
              aria-label={`Problems: ${diagnostics.errors} errors, ${diagnostics.warnings} warnings`}
              data-testid="file-editor-problems-trigger"
            >
              <AlertCircleIcon className="size-3 shrink-0" aria-hidden="true" />
              <span>{diagnostics.errors}</span>
              <AlertTriangleIcon className="ml-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>{diagnostics.warnings}</span>
            </button>
            {diagnostics.total > 0 ? (
              <span className="hidden items-center @[340px]/editor-statusbar:inline-flex">
                <button
                  type="button"
                  className={cn(STATUS_BUTTON_CLASS, "px-0.5")}
                  onClick={onPreviousProblem}
                  title="Previous problem (⇧F8)"
                  aria-label="Previous problem"
                  data-testid="file-editor-prev-problem"
                >
                  <ChevronUpIcon className="size-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className={cn(STATUS_BUTTON_CLASS, "px-0.5")}
                  onClick={onNextProblem}
                  title="Next problem (F8)"
                  aria-label="Next problem"
                  data-testid="file-editor-next-problem"
                >
                  <ChevronDownIcon className="size-3" aria-hidden="true" />
                </button>
              </span>
            ) : null}
          </div>
        ) : null}

        {untrustedDismissed && onTrustFolder ? (
          <button
            type="button"
            className={cn(STATUS_BUTTON_CLASS, "text-warning")}
            onClick={onTrustFolder}
            title="Trust this folder and start language servers"
            aria-label="Trust this folder and start language servers"
            data-testid="file-editor-statusbar-trust"
          >
            <ShieldAlertIcon className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">LSP paused</span>
          </button>
        ) : null}

        <button
          type="button"
          className={cn(STATUS_BUTTON_CLASS, "hidden @[340px]/editor-statusbar:inline-flex")}
          onClick={onOpenSymbols}
          title="Go to symbol (⇧⌥O)"
          aria-label="Go to symbol"
          data-testid="file-editor-statusbar-outline"
        >
          <ListTreeIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>Outline</span>
        </button>
      </div>

      <div className="flex min-w-0 shrink-0 items-center gap-0.5">
        <button
          type="button"
          className={cn(STATUS_BUTTON_CLASS, "font-mono")}
          onClick={onOpenGoToLine}
          title="Go to line or column (⌃G)"
          aria-label={`Cursor at ${cursorLabel}. Go to line`}
          data-testid="file-editor-cursor"
        >
          {cursorLabel}
        </button>

        <button
          type="button"
          className={cn(
            STATUS_BUTTON_CLASS,
            "hidden @[340px]/editor-statusbar:inline-flex",
            softWrap && "bg-selected text-foreground",
          )}
          aria-pressed={softWrap}
          onClick={onToggleSoftWrap}
          title={softWrap ? "Disable word wrap" : "Enable word wrap"}
          aria-label="Toggle word wrap"
          data-testid="file-editor-statusbar-wrap"
        >
          <WrapTextIcon className="size-3 shrink-0" aria-hidden="true" />
          <span>Wrap</span>
        </button>

        <button
          type="button"
          className={cn(
            STATUS_BUTTON_CLASS,
            "hidden @[600px]/editor-statusbar:inline-flex",
            showWhitespace && "bg-selected text-foreground",
          )}
          aria-pressed={showWhitespace}
          onClick={onToggleShowWhitespace}
          title={showWhitespace ? "Hide whitespace markers" : "Show whitespace markers"}
          aria-label="Toggle whitespace markers"
          data-testid="file-editor-statusbar-whitespace"
        >
          <span>Whitespace</span>
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(STATUS_BUTTON_CLASS, "hidden @[460px]/editor-statusbar:inline-flex")}
              title="Change indentation setting"
              aria-label={`Indentation: ${formatIndentLabel(indentStyle, indentUnit)}`}
              data-testid="file-editor-statusbar-indent"
            >
              <span>{formatIndentLabel(indentStyle, indentUnit)}</span>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuRadioGroup
              value={indentStyle}
              onValueChange={(value) => onChangeIndentStyle(value as IndentStyleSetting)}
            >
              {INDENT_OPTIONS.map(([value, label]) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          className={cn(STATUS_BUTTON_CLASS, "hidden font-mono @[400px]/editor-statusbar:inline-flex")}
          onClick={onToggleLineEnding}
          title={`Line ending: ${lineEnding.toUpperCase()} (click to switch to ${lineEnding === "lf" ? "CRLF" : "LF"})`}
          aria-label={`Line ending ${lineEnding.toUpperCase()}, click to switch`}
          data-testid="file-editor-eol"
        >
          {lineEnding.toUpperCase()}
        </button>

        <span
          className="hidden shrink-0 px-1 font-mono text-ui-sm text-foreground-subtlest @[660px]/editor-statusbar:inline"
          title="Character encoding"
        >
          UTF-8
        </span>

        <span
          className="hidden max-w-28 shrink-0 truncate px-1 text-ui-sm text-foreground-subtle @[420px]/editor-statusbar:inline"
          title={`Language: ${languageLabel}`}
          data-testid="file-editor-language"
        >
          {languageLabel}
        </span>
      </div>
    </div>
  );
}
