// The browser address bar input with suggestions from the browser's own history (row 1800).
import { useMemo, useState } from "react";
import { suggestBrowserHistory, type BrowserHistoryEntry } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { useBrowserHistory } from "@/browser-use/useBrowserHistory.js";

export function BrowserAddressInput({
  value,
  placeholder,
  testId,
  onChange,
  onPickSuggestion,
}: {
  value: string;
  placeholder: string;
  testId: string;
  onChange: (value: string) => void;
  /** The user chose a history suggestion: open exactly this page. */
  onPickSuggestion?: (entry: BrowserHistoryEntry) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(-1);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  // Only text the user typed is suggested for; an address the page set (after a navigation) is not.
  const [typed, setTyped] = useState<string | null>(null);
  const entries = useBrowserHistory(focused && Boolean(onPickSuggestion));
  const suggestions = useMemo(
    () => (entries && focused && typed === value && dismissedFor !== value ? suggestBrowserHistory(entries, value) : []),
    [dismissedFor, entries, focused, value],
  );
  const pick = (entry: BrowserHistoryEntry) => {
    setDismissedFor(entry.url);
    setActive(-1);
    onPickSuggestion?.(entry);
  };
  return (
    <div className="relative min-w-16 flex-1">
      <Input
        type="text"
        value={value}
        data-testid={testId}
        size="sm"
        className="h-7 rounded-lg placeholder:text-foreground-subtlest"
        role="combobox"
        aria-expanded={suggestions.length > 0}
        aria-autocomplete="list"
        aria-controls="browser-address-suggestions"
        onChange={(event) => {
          setActive(-1);
          setDismissedFor(null);
          setTyped(event.target.value);
          onChange(event.target.value);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
        onKeyDown={(event) => {
          if (suggestions.length === 0) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActive((index) => (index + 1) % suggestions.length);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((index) => (index <= 0 ? suggestions.length - 1 : index - 1));
          } else if (event.key === "Escape") {
            setDismissedFor(value);
          } else if (event.key === "Enter" && active >= 0) {
            event.preventDefault();
            pick(suggestions[active]!);
          }
        }}
        placeholder={placeholder}
        spellCheck={false}
      />
      {suggestions.length > 0 ? (
        <ul
          id="browser-address-suggestions"
          role="listbox"
          data-testid="browser-address-suggestions"
          className="absolute left-0 top-full z-50 mt-1 max-h-72 w-72 max-w-[80vw] overflow-auto rounded-lg border border-border bg-popover p-1 shadow-md"
        >
          {suggestions.map((entry, index) => (
            <li key={entry.url} role="option" aria-selected={index === active}>
              <button
                type="button"
                className={`flex w-full min-w-0 flex-col rounded-md px-2 py-1 text-left hover:bg-surface-hover ${index === active ? "bg-surface-hover" : ""}`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(entry);
                }}
              >
                <span className="truncate text-ui-sm text-foreground">{entry.title || entry.url}</span>
                <span className="truncate text-ui-xs text-foreground-subtle">{entry.url}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
