// Help ▸ Keyboard Shortcuts (⌘/): a searchable sheet generated from the shortcut registry and the
// user's effective bindings (specs/native-desktop-edges.md). Changing a binding happens in
// Settings → Shortcuts, which the sheet links to.
import { useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Kbd, KbdGroup } from "@/components/ui/kbd.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildKeyboardShortcutSheetRows,
  filterKeyboardShortcutSheetRows,
} from "@/lib/keyboardShortcutSheet.js";
import { REVIEW_PANE_SHORTCUTS } from "@/GitPane/reviewKeeps.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { formatShortcutBindingLabel, formatShortcutBindingLabelParts } from "@/shortcuts/label.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";

export function KeyboardShortcutsDialog({
  open,
  onOpenChange,
  onOpenShortcutSettings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenShortcutSettings: () => void;
}) {
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const effective = useEffectiveShortcutBindings();
  const [query, setQuery] = useState("");
  const searchId = useId();
  const rows = useMemo(
    () =>
      buildKeyboardShortcutSheetRows({
        effective,
        overrides: settings?.shortcutBindings,
        isApple: isAppleKeyboardPlatform(),
        label: (commandId) => intl.formatMessage({ id: `settings.shortcuts.command.${commandId}` }),
        formatBinding: (binding) => formatShortcutBindingLabel(binding),
      }),
    [effective, intl, settings?.shortcutBindings],
  );
  const visibleRows = useMemo(() => filterKeyboardShortcutSheetRows(rows, query), [query, rows]);
  const reviewRows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return REVIEW_PANE_SHORTCUTS.map((entry) => ({
      id: entry.id,
      binding: entry.binding,
      label: intl.formatMessage({ id: entry.labelId }),
    })).filter(
      (row) => !needle || row.label.toLowerCase().includes(needle) || row.binding.toLowerCase() === needle,
    );
  }, [intl, query]);
  const notSet = intl.formatMessage({ id: "nativeEdges.shortcuts.notSet" });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
    >
      <DialogContent
        data-testid="keyboard-shortcuts-dialog"
        className="flex max-h-[min(80vh,640px)] w-[min(560px,calc(100vw-2rem))] max-w-none flex-col gap-3"
      >
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {intl.formatMessage({ id: "nativeEdges.shortcuts.title" })}
        </DialogTitle>
        <DialogDescription className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "nativeEdges.shortcuts.description" })}
        </DialogDescription>
        <label htmlFor={searchId} className="sr-only">
          {intl.formatMessage({ id: "nativeEdges.shortcuts.search" })}
        </label>
        <Input
          id={searchId}
          autoFocus
          value={query}
          placeholder={intl.formatMessage({ id: "nativeEdges.shortcuts.search" })}
          onChange={(event) => setQuery(event.target.value)}
          data-testid="keyboard-shortcuts-search"
        />
        <div className="min-h-0 flex-1 overflow-y-auto" role="region" aria-live="polite">
          {visibleRows.length === 0 ? (
            <p className="px-1 py-4 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "nativeEdges.shortcuts.noMatches" })}
            </p>
          ) : (
            <table className="w-full border-collapse text-ui-base">
              <thead className="sr-only">
                <tr>
                  <th scope="col">{intl.formatMessage({ id: "nativeEdges.shortcuts.command" })}</th>
                  <th scope="col">{intl.formatMessage({ id: "nativeEdges.shortcuts.keys" })}</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.commandId} className="border-b border-border last:border-b-0">
                    <td className="py-2 pr-3 text-foreground">{row.label}</td>
                    <td className="py-2 text-right">
                      {row.bindings.length === 0 ? (
                        <span className="text-ui-sm text-foreground-subtle">{notSet}</span>
                      ) : (
                        <span className="inline-flex flex-wrap justify-end gap-2">
                          {row.bindings.map((binding) => (
                            <span key={binding} className="inline-flex">
                              <span className="sr-only">{formatShortcutBindingLabel(binding)}</span>
                              <KbdGroup aria-hidden="true">
                                {formatShortcutBindingLabelParts(binding).map((part, index) => (
                                  <Kbd key={`${part}-${index}`}>{part}</Kbd>
                                ))}
                              </KbdGroup>
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {reviewRows.length > 0 ? (
          <div className="flex flex-col gap-1" data-testid="keyboard-shortcuts-review-pane">
            <p className="text-ui-sm font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "git.review.shortcuts.heading" })}
            </p>
            {reviewRows.map((row) => (
              <div key={row.id} className="flex items-center justify-between text-ui-base">
                <span className="text-foreground">{row.label}</span>
                <Kbd>{row.binding}</Kbd>
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex justify-end">
          <Button
            variant="outline"
            onClick={() => {
              onOpenChange(false);
              onOpenShortcutSettings();
            }}
          >
            {intl.formatMessage({ id: "nativeEdges.shortcuts.customize" })}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
