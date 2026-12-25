import { Keyboard, Pencil, Trash2 } from "lucide-react";
import type { ShortcutCommandEntry, ShortcutCommandId } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Kbd, KbdGroup } from "@/components/ui/kbd.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatShortcutBindingLabelParts } from "@/shortcuts/label.js";

export interface RecordingState {
  commandId: ShortcutCommandId;
  /** The recording model: replace = Replacement of a link ( bindingIndex referring to the existing, null = not distributed in Article 1); add = Add one to the order. */
  mode: "replace" | "add";
  /** replace the target of the model; add The model is null. */
  bindingIndex: number | null;
  /** Real-time Preview of the Recording label; null There is no complete combination yet. */
  preview: string | null;
  /** Conflict / Not valid ( i18n the resulting copy), displayed in red. */
  error: string | null;
  /** The command being occupied by another app is confirmed when attached; "keep attached" is a second confirmation after attaching (system-reserved keys give no confirmation entry). */
  conflictBinding: string | null;
}

interface ShortcutBindingRowProps {
  entry: ShortcutCommandEntry;
  /** Formatted command name for display. */
  commandLabel: string;
  bindings: readonly string[];
  /** Whether the shortcut was customized by the user. */
  isOverridden: boolean;
  isRecording: boolean;
  recording: RecordingState | null;
  /** Indicates menu-accelerator shortcuts that cannot be rebound in web mode. */
  menuChannelUnavailable: boolean;
  /** Callback to record a new key sequence for a binding index. */
  onRecord: (bindingIndex: number | null) => void;
  onSteal: (binding: string) => void;
  /** Clear all shortcuts for this command (unbinds key combinations). */
  onClearAll: () => void;
}

/**
 * Shortcut settings page command rows: the command names in the left column are listed vertically, and the right column lists the commands
 * they are bound to — one row per binding: a keycap + pen (click to re-record); recording mode is embedded in the corresponding
 * not supported for adding/removing a binding (replacement only); operations are grouped under the "reset all" bar.
 */
/** Shared by the group header and every row so the columns line up. */
export const SHORTCUT_ROW_GRID_CLASSNAME = "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_32px]";

export function ShortcutBindingRow({
  entry,
  commandLabel,
  bindings,
  isOverridden,
  isRecording,
  recording,
  menuChannelUnavailable,
  onRecord,
  onSteal,
  onClearAll,
}: ShortcutBindingRowProps) {
  const { intl } = useOrvletIntl();
  const conflictBinding = isRecording ? recording?.conflictBinding : null;

  // Recording starts: kbd elements appearing in replaced articles / Additional location (preview) steal focus.
  function renderRecorder() {
    return (
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex items-center gap-2">
          <Keyboard className="size-4 text-foreground-subtle" />
          <kbd
            ref={(el) => {
              // Recording starts by taking focus: move focus away from the edited elements (such as the search box above).
              // Other Chinese IMEs insert Shift+letter into the composition input; the recorder can only receive
              // isComposing/229 noise events appear to be an "unrecognized" Shift combination.
              el?.focus();
            }}
            tabIndex={-1}
            className="w-fit rounded-md bg-surface px-2 py-1 font-mono text-ui-sm outline-none"
          >
            {recording?.preview ?? intl.formatMessage({ id: "settings.shortcuts.recording" })}
          </kbd>
        </span>
        {recording?.error ? (
          <span
            className="text-ui-sm text-destructive"
            data-testid={`settings-shortcut-error-${entry.id}`}
          >
            {recording.error}
          </span>
        ) : (
          <span className="text-ui-xs text-foreground-subtlest">
            {intl.formatMessage({ id: "settings.shortcuts.recordingHint" })}
          </span>
        )}
        {conflictBinding ? (
          <Button
            variant="outline"
            size="xs"
            className="w-fit"
            data-testid={`settings-shortcut-steal-${entry.id}`}
            onClick={() => onSteal(conflictBinding)}
          >
            {intl.formatMessage({ id: "settings.shortcuts.stealConfirm" })}
          </Button>
        ) : null}
      </span>
    );
  }

  /**
   * A single line of linking: a key key ( shadcn Kbd The same amount, h-5/min-w-5 The symbol is in line with the size of the letter+
   * The pen (click the keyboard or the pen to replace the item). the keyboard only covers the color of the letter (Custom) = Colour, not communicated bg:
   * bg-inherit will be cn of tailwind-merge covered Kbd The Basic bg-muted The ancestors are clear
   * The chip color is gone.
   */
  function renderBinding(binding: string, index: number) {
    return (
      // The pencil sits at the cell's trailing edge, so pencils form one column whatever the key count.
      <span key={binding} className="flex w-full items-center justify-between gap-2">
        <button
          type="button"
          disabled={menuChannelUnavailable}
          className="w-fit rounded-lg px-0 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-60"
          aria-label={intl.formatMessage(
            { id: "settings.shortcuts.rebindAria" },
            { command: commandLabel },
          )}
          data-testid={`settings-shortcut-bind-${entry.id}-${index}`}
          onClick={() => onRecord(index)}
        >
          <KbdGroup>
            {formatShortcutBindingLabelParts(binding).map((part, partIndex) => (
              <Kbd
                key={`${part}-${partIndex}`}
                className={`h-6 min-w-6 border border-border bg-surface px-1.5 text-ui-sm ${isOverridden ? "text-brand" : ""}`}
              >
                {part}
              </Kbd>
            ))}
          </KbdGroup>
        </button>
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={menuChannelUnavailable}
          aria-label={intl.formatMessage(
            { id: "settings.shortcuts.rebindAria" },
            { command: commandLabel },
          )}
          data-testid={`settings-shortcut-edit-${entry.id}-${index}`}
          onClick={() => onRecord(index)}
        >
          <Pencil className="size-3.5" />
        </Button>
      </span>
    );
  }

  return (
    <div
      className={`grid ${SHORTCUT_ROW_GRID_CLASSNAME} items-center gap-3 py-2.5 text-ui-base`}
      data-testid={`settings-shortcut-row-${entry.id}`}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 truncate" title={commandLabel}>{commandLabel}</span>
        {/* Scope: only the composer scope is marked; global is the default and stays readable to assistive tech. */}
        <span
          className={entry.scope === "composer" ? "shrink-0 rounded-md bg-surface px-1.5 py-px text-ui-xs text-foreground-subtle" : "sr-only"}
          data-testid={`settings-shortcut-scope-${entry.id}`}
        >
          {entry.scope === "composer"
            ? intl.formatMessage({ id: "settings.shortcuts.scopeComposer" })
            : intl.formatMessage({ id: "settings.shortcuts.scopeGlobal" })}
        </span>
      </span>
      <span className="flex min-w-0 flex-col items-stretch gap-1.5">
        {bindings.map((binding, index) =>
          isRecording && recording?.mode === "replace" && recording.bindingIndex === index
            ? renderRecorder()
            : renderBinding(binding, index),
        )}
        {/* Not assigned orders Article 1: bindings Full-time recording for the key-point cell */}
        {isRecording && recording?.mode === "replace" && recording?.bindingIndex === null
          ? renderRecorder()
          : null}
        {bindings.length === 0 && !isRecording ? (
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={menuChannelUnavailable}
              className="w-fit rounded-lg px-0 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-60"
              aria-label={intl.formatMessage(
                { id: "settings.shortcuts.rebindAria" },
                { command: commandLabel },
              )}
              data-testid={`settings-shortcut-bind-${entry.id}-unassigned`}
              onClick={() => onRecord(null)}
            >
              <Kbd className="h-6 min-w-6 border border-border bg-surface px-1.5 text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: "settings.shortcuts.notSet" })}
              </Kbd>
            </button>
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={menuChannelUnavailable}
              aria-label={intl.formatMessage(
                { id: "settings.shortcuts.rebindAria" },
                { command: commandLabel },
              )}
              data-testid={`settings-shortcut-edit-${entry.id}-unassigned`}
              onClick={() => onRecord(null)}
            >
              <Pencil className="size-3.5" />
            </Button>
          </span>
        ) : null}
      </span>
      <Button
        variant="ghost"
        size="icon"
        aria-label={intl.formatMessage(
          { id: "settings.shortcuts.clearAria" },
          { command: commandLabel },
        )}
        // Keep column width aligned, but avoid showing dozens of dead clear icons on unassigned rows.
        className={bindings.length === 0 ? "invisible pointer-events-none" : undefined}
        disabled={menuChannelUnavailable || bindings.length === 0}
        onClick={onClearAll}
        data-testid={`settings-shortcut-clear-${entry.id}`}
      >
        <Trash2 className="size-4" />
      </Button>
    </div>
  );
}
