import type { ReactNode } from "react";
import { Keyboard, Search, X } from "lucide-react";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import type { ShortcutKeySearch } from "./useShortcutKeySearch.js";

interface ShortcutSearchBarProps {
  query: string;
  onQueryChange: (value: string) => void;
  keySearch: ShortcutKeySearch;
  /** Armed and line-in recording are interdependent: activate key search before canceling ongoing line-in recordings. */
  onArmKeySearch: () => void;
  /** Operation area on the right side of the search bar (the "reset all" button). */
  actions?: ReactNode;
}

/** Shortcut settings page search bar: text search box + VSCode-style "Search by Combined Key" button. */
export function ShortcutSearchBar({
  query,
  onQueryChange,
  keySearch,
  onArmKeySearch,
  actions,
}: ShortcutSearchBarProps) {
  const { intl } = useOrvletIntl();
  // VSCode-like display: the captured combination key is shown as the input box text from the left (an alternative to the text search term,
  // the text filtering conditions still apply; clearing with × returns to pure text search).
  const keyLabel =
    keySearch.binding !== null ? formatShortcutBindingLabel(keySearch.binding) : null;

  return (
    <div className="flex gap-2">
      <div className="relative flex-1">
        <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-foreground-subtle" />
        <Input
          className={`pl-9 ${keyLabel !== null ? "pr-16 font-mono text-brand" : "pr-9"}`}
          placeholder={
            keySearch.armed
              ? intl.formatMessage({ id: "settings.shortcuts.keySearchPlaceholder" })
              : intl.formatMessage({ id: "settings.shortcuts.searchPlaceholder" })
          }
          value={keyLabel ?? query}
          onChange={(e) => onQueryChange(e.target.value)}
          // The armed keyboard incident was window capture Exclusion; after capture is shown as a combination label Not to edit text,
          // both of them readOnly, Prevented IME/Difference from the focus remains
          readOnly={keySearch.armed || keyLabel !== null}
          data-testid="settings-shortcut-search-input"
        />
        {keyLabel !== null ? (
          <button
            type="button"
            aria-label={intl.formatMessage({ id: "settings.shortcuts.keySearchClearAria" })}
            data-testid="settings-shortcut-key-search-clear"
            className="absolute right-9 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-foreground-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={keySearch.clear}
          >
            <X className="size-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={intl.formatMessage({ id: "settings.shortcuts.keySearchAria" })}
          aria-pressed={keySearch.armed}
          data-testid="settings-shortcut-key-search"
          className={`absolute right-2.5 top-1/2 -translate-y-1/2 rounded-sm p-1 focus-visible:outline-2 focus-visible:outline-offset-2 ${
            keySearch.armed ? "text-brand" : "text-foreground-subtle hover:text-foreground"
          }`}
          onClick={() => {
            if (!keySearch.armed) {
              onArmKeySearch();
            }
            keySearch.toggle();
          }}
        >
          <Keyboard className="size-4" />
        </button>
      </div>
      {actions}
    </div>
  );
}
