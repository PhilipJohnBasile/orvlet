/**
 * Find bar of an integrated terminal (specs/terminal-search.md). Rendered over the top-right
 * corner of the terminal; the xterm search addon does the matching and highlighting.
 */
import { CaseSensitive, ChevronDown, ChevronUp, Regex, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { SearchAddon } from "@xterm/addon-search";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import {
  buildTerminalSearchOptions,
  formatTerminalSearchResultLabel,
  readTerminalSearchColors,
  resolveTerminalSearchFieldKey,
  type TerminalSearchResults,
  type TerminalSearchState,
} from "@/terminal/terminalSearch.js";

export interface TerminalSearchCommand {
  kind: "focus" | "next" | "previous";
  seq: number;
  /** Row 2386: a query chosen in the Command Center, restored before the first match is shown. */
  query?: string;
}

/** The last query of each terminal, so reopening the bar restores it (spec: Behavior). */
const lastStateByAddon = new WeakMap<SearchAddon, TerminalSearchState>();

function readCssVariable(name: string): string {
  if (typeof document === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name);
}

export function TerminalSearchBar({
  addon,
  command,
  onClose,
}: {
  addon: SearchAddon;
  /** Changes to this object (new seq) focus the field or move between matches. */
  command: TerminalSearchCommand;
  onClose: () => void;
}) {
  const { intl } = useOrvletIntl();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [state, setState] = useState<TerminalSearchState>(
    () => lastStateByAddon.get(addon) ?? { query: "", caseSensitive: false, regex: false },
  );
  const [results, setResults] = useState<TerminalSearchResults | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const isApple = isAppleKeyboardPlatform();

  useEffect(() => {
    const subscription = addon.onDidChangeResults((next) => setResults(next));
    return () => subscription.dispose();
  }, [addon]);

  const run = useCallback(
    (
      direction: "next" | "previous",
      incremental: boolean,
      nextState: TerminalSearchState = stateRef.current,
    ) => {
      const options = buildTerminalSearchOptions(
        nextState,
        readTerminalSearchColors(readCssVariable),
        incremental,
      );
      if (!options) {
        addon.clearDecorations();
        setResults(null);
        return;
      }
      if (direction === "next") addon.findNext(nextState.query, options);
      else addon.findPrevious(nextState.query, options);
    },
    [addon],
  );

  useEffect(() => {
    if (command.kind === "focus") {
      if (command.query !== undefined) {
        const next = { ...stateRef.current, query: command.query };
        lastStateByAddon.set(addon, next);
        stateRef.current = next;
        setState(next);
        run("next", false, next);
      }
      inputRef.current?.focus();
      inputRef.current?.select();
      if (command.query === undefined && stateRef.current.query) run("next", true);
      return;
    }
    run(command.kind, false);
    // `command.seq` changes for every request, even when the kind repeats.
  }, [command, run]);

  // Closing clears every highlight.
  useEffect(() => () => addon.clearDecorations(), [addon]);

  const update = (patch: Partial<TerminalSearchState>) => {
    const next = { ...stateRef.current, ...patch };
    lastStateByAddon.set(addon, next);
    setState(next);
    run("next", true, next);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const action = resolveTerminalSearchFieldKey(event.nativeEvent, isApple);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") onClose();
    else run(action, false);
  };

  const label = formatTerminalSearchResultLabel(state, results, {
    noResults: intl.formatMessage({ id: "terminal.search.noResults" }),
    invalidRegex: intl.formatMessage({ id: "terminal.search.invalidRegex" }),
  });
  const toggleClass = (active: boolean) =>
    cn("text-foreground-subtle", active && "bg-selected text-foreground hover:bg-selected");

  return (
    <div
      role="search"
      data-testid="terminal-search-bar"
      className="absolute top-1 right-1 left-1 z-10 ml-auto flex max-w-md flex-col gap-1 rounded-lg border border-popover-border bg-popover p-1 shadow-md"
      onMouseDown={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-center gap-1">
        <input
          ref={inputRef}
          value={state.query}
          onChange={(event) => update({ query: event.target.value })}
          onKeyDown={handleKeyDown}
          placeholder={intl.formatMessage({ id: "terminal.search.placeholder" })}
          aria-label={intl.formatMessage({ id: "terminal.search.placeholder" })}
          spellCheck={false}
          className="h-6 min-w-0 flex-1 rounded-md border border-input-border bg-input px-2 text-ui-sm text-foreground outline-none placeholder:text-foreground-subtlest focus:border-input-border-focused"
        />
        <span
          aria-live="polite"
          data-testid="terminal-search-count"
          className="shrink-0 px-1 text-center text-ui-xs text-foreground-subtle tabular-nums"
        >
          {label}
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-pressed={state.caseSensitive}
          title={intl.formatMessage({ id: "terminal.search.matchCase" })}
          aria-label={intl.formatMessage({ id: "terminal.search.matchCase" })}
          className={toggleClass(state.caseSensitive)}
          onClick={() => update({ caseSensitive: !state.caseSensitive })}
        >
          <CaseSensitive />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-pressed={state.regex}
          title={intl.formatMessage({ id: "terminal.search.regex" })}
          aria-label={intl.formatMessage({ id: "terminal.search.regex" })}
          className={toggleClass(state.regex)}
          onClick={() => update({ regex: !state.regex })}
        >
          <Regex />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title={intl.formatMessage({ id: "terminal.search.previous" })}
          aria-label={intl.formatMessage({ id: "terminal.search.previous" })}
          onClick={() => run("previous", false)}
        >
          <ChevronUp />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title={intl.formatMessage({ id: "terminal.search.next" })}
          aria-label={intl.formatMessage({ id: "terminal.search.next" })}
          onClick={() => run("next", false)}
        >
          <ChevronDown />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          title={intl.formatMessage({ id: "terminal.search.close" })}
          aria-label={intl.formatMessage({ id: "terminal.search.close" })}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
    </div>
  );
}
