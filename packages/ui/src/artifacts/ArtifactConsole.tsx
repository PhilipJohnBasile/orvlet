// Console drawer for artifact and widget webviews (specs/artifacts.md, "Console"). The renderer only
// listens to the webview's `console-message` event; nothing is injected into the guest.
import { CopyIcon, TerminalSquareIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import {
  EMPTY_ARTIFACT_CONSOLE,
  appendConsoleMessage,
  appendConsoleReload,
  consoleText,
  type ArtifactConsoleState,
  type ConsoleMessageLike,
} from "./artifactConsoleBuffer.js";

export interface ArtifactConsoleHandle {
  /** Messages; kept current only while the drawer is open. */
  state: ArtifactConsoleState;
  /** Warnings and errors since the last Clear; cheap, always current (at most every 250 ms). */
  counts: { warnings: number; errors: number };
  /** Ref callback for the `<webview>` element. */
  attach: (element: HTMLElement | null) => void;
  clear: () => void;
}

export const ARTIFACT_CONSOLE_FLUSH_MS = 250;

/**
 * Listens to the guest's `console-message` events. Messages go into a bounded buffer outside React;
 * the view is updated at most every 250 ms, and only the counts are updated while the drawer is
 * closed, so a chatty page cannot make the transcript re-render per message.
 */
export function useArtifactConsole(mountUrl: string | null, open = true): ArtifactConsoleHandle {
  const buffer = useRef<ArtifactConsoleState>(EMPTY_ARTIFACT_CONSOLE);
  const countsRef = useRef({ warnings: 0, errors: 0 });
  const openRef = useRef(open);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [state, setState] = useState<ArtifactConsoleState>(EMPTY_ARTIFACT_CONSOLE);
  const [counts, setCounts] = useState({ warnings: 0, errors: 0 });
  const [element, setElement] = useState<HTMLElement | null>(null);
  const lastUrl = useRef<string | null>(null);

  const flush = useCallback(() => {
    timer.current = null;
    setCounts((current) =>
      current.warnings === countsRef.current.warnings && current.errors === countsRef.current.errors
        ? current
        : { ...countsRef.current },
    );
    if (openRef.current) setState(buffer.current);
  }, []);
  const schedule = useCallback(() => {
    if (timer.current === null) timer.current = setTimeout(flush, ARTIFACT_CONSOLE_FLUSH_MS);
  }, [flush]);

  useEffect(() => {
    openRef.current = open;
    if (open) setState(buffer.current);
  }, [open]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  useEffect(() => {
    if (!mountUrl || mountUrl === lastUrl.current) return;
    const first = lastUrl.current === null;
    lastUrl.current = mountUrl;
    if (!first) {
      buffer.current = appendConsoleReload(buffer.current, mountUrl);
      schedule();
    }
  }, [mountUrl, schedule]);

  useEffect(() => {
    if (!element) return;
    const listener = (event: Event) => {
      buffer.current = appendConsoleMessage(buffer.current, event as unknown as ConsoleMessageLike);
      const last = buffer.current.entries.at(-1);
      if (last?.kind === "message" && last.level === "warning") countsRef.current.warnings += 1;
      if (last?.kind === "message" && last.level === "error") countsRef.current.errors += 1;
      schedule();
    };
    element.addEventListener("console-message", listener);
    return () => element.removeEventListener("console-message", listener);
  }, [element, schedule]);

  const attach = useCallback((next: HTMLElement | null) => setElement(next), []);
  const clear = useCallback(() => {
    buffer.current = EMPTY_ARTIFACT_CONSOLE;
    countsRef.current = { warnings: 0, errors: 0 };
    setState(EMPTY_ARTIFACT_CONSOLE);
    setCounts({ warnings: 0, errors: 0 });
  }, []);
  return { state, counts, attach, clear };
}

const LEVEL_CLASS = {
  debug: "text-foreground-subtlest",
  info: "text-foreground",
  warning: "text-warning",
  error: "text-destructive",
} as const;

export function ArtifactConsoleToggle(props: { handle: ArtifactConsoleHandle; open: boolean; onToggle: () => void }) {
  const { warnings, errors } = props.handle.counts;
  const problems = warnings + errors;
  return (
    <Button
      size="xs"
      variant={props.open ? "secondary" : "ghost"}
      aria-pressed={props.open}
      data-testid="artifact-console-toggle"
      onClick={props.onToggle}
    >
      <TerminalSquareIcon className="size-3.5" /> Console
      {problems > 0 ? (
        <span
          className={errors > 0 ? "rounded bg-destructive px-1 text-ui-xs text-destructive-foreground" : "rounded bg-warning px-1 text-ui-xs text-warning-foreground"}
          aria-label={`${errors} errors, ${warnings} warnings`}
        >
          {problems}
        </span>
      ) : null}
    </Button>
  );
}

export function ArtifactConsolePanel(props: { handle: ArtifactConsoleHandle }) {
  const { state, clear } = props.handle;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(consoleText(state));
      toast("Console copied");
    } catch {
      toast("The console could not be copied");
    }
  };
  return (
    <div className="flex max-h-48 min-h-20 flex-col border-t border-border bg-background" data-testid="artifact-console">
      <div className="flex items-center gap-1 border-b border-border px-2 py-0.5">
        <span className="text-ui-xs text-foreground-subtle">Console</span>
        <div className="flex-1" />
        <Button size="xs" variant="ghost" onClick={() => void copy()} disabled={state.entries.length === 0}>
          <CopyIcon className="size-3.5" /> Copy
        </Button>
        <Button size="xs" variant="ghost" onClick={clear} disabled={state.entries.length === 0}>
          Clear
        </Button>
      </div>
      <ol className="min-h-0 flex-1 overflow-auto px-2 py-1 font-mono text-ui-xs" aria-label="Console messages">
        {state.entries.length === 0 ? (
          <li className="text-foreground-subtlest">No messages.</li>
        ) : (
          state.entries.map((entry) =>
            entry.kind === "separator" ? (
              <li key={entry.id} className="my-0.5 border-t border-border pt-0.5 text-foreground-subtlest">
                {entry.text}
              </li>
            ) : (
              <li key={entry.id} className={`whitespace-pre-wrap break-words ${LEVEL_CLASS[entry.level]}`} data-level={entry.level}>
                {entry.text}
                {entry.source ? (
                  <span className="text-foreground-subtlest">
                    {" "}
                    ({entry.source}
                    {entry.line ? `:${entry.line}` : ""})
                  </span>
                ) : null}
              </li>
            ),
          )
        )}
      </ol>
    </div>
  );
}
