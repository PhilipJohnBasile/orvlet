// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Prompt-history search of the composer (specs/composer-v508-draft-history-quote-paste.md, rows 1671,
// 2061 and 2062).
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { HISTORY_NAVIGATION_UPDATE_TAG } from "@/lib/editorUpdateTags.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import {
  highlightRuns,
  PROMPT_HISTORY_SCOPES,
  type PromptHistoryScope,
  type RankedPromptHistoryHit,
} from "@/lib/promptHistorySearch.js";
import { HISTORY_SEARCH_MAX_RESULTS, type ComposerV508Extensions } from "@/prompt-editor/composerV508Types.js";
import { replaceComposerText } from "@/prompt-editor/composerText.js";
import { matchesShortcutBinding } from "@/shortcuts/bindings.js";

/** Cmd+S on Apple keyboards, Ctrl+S elsewhere (row 2061). */
export function isSaveAsTemplateKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  if (event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return false;
  return isAppleKeyboardPlatform() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

const SCOPE_LABELS: Record<PromptHistoryScope, string> = {
  chat: "This chat",
  workspace: "Workspace",
  project: "Project",
  everywhere: "Everywhere",
};

function HighlightedText({ text, indices }: { text: string; indices: readonly number[] }) {
  return (
    <>
      {highlightRuns(text, indices).map((run, position) =>
        run.match ? (
          <mark key={position} className="bg-transparent font-semibold text-foreground underline decoration-accent">
            {run.text}
          </mark>
        ) : (
          <span key={position}>{run.text}</span>
        ),
      )}
    </>
  );
}

/** Match positions of a plain substring query (the search without history metadata). */
function substringIndices(text: string, query: string): number[] {
  const needle = query.trim().toLowerCase();
  const at = needle ? text.toLowerCase().indexOf(needle) : -1;
  return at < 0 ? [] : Array.from({ length: needle.length }, (_, offset) => at + offset);
}

/**
 * Rows 1671 and 2062: Ctrl+R opens a search box over earlier prompts. Matches are ranked fuzzily with the
 * matching characters highlighted; Tab opens a preview with the full text, its chat, workspace and time;
 * Alt+Left and Alt+Right (or the buttons) switch the scope; Enter inserts, Shift+Enter opens the source
 * chat, Escape cancels.
 */
export function PromptHistorySearchPlugin({ extensions, disabled }: { extensions: ComposerV508Extensions; disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const ref = useRef(extensions);
  ref.current = extensions;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [scope, setScope] = useState<PromptHistoryScope>("everywhere");
  const [previewOpen, setPreviewOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const results: RankedPromptHistoryHit[] = !open
    ? []
    : ref.current.searchPromptHistoryHits
      ? ref.current.searchPromptHistoryHits(query, scope).slice(0, HISTORY_SEARCH_MAX_RESULTS)
      : (ref.current.searchPromptHistory?.(query) ?? [])
          .slice(0, HISTORY_SEARCH_MAX_RESULTS)
          .map((text) => ({ text, workspacePath: "", source: "saved" as const, score: 0, indices: substringIndices(text, query) }));
  const matches = results.map((result) => result.text);
  const hasScopes = Boolean(ref.current.searchPromptHistoryHits);
  useEffect(() => {
    if (disabled) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!ref.current.searchPromptHistory && !ref.current.searchPromptHistoryHits) return;
      if (event.isComposing) return;
      if (!ref.current.bindings.composerSearchPromptHistory.some((binding) => matchesShortcutBinding(event, binding))) return;
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setIndex(0);
      setPreviewOpen(false);
      setOpen(true);
    };
    return editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("keydown", onKeyDown, true);
      root?.addEventListener("keydown", onKeyDown, true);
    });
  }, [disabled, editor]);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  const close = useCallback(() => {
    setOpen(false);
    editor.focus();
  }, [editor]);
  const changeScope = (next: PromptHistoryScope) => {
    setScope(next);
    setIndex(0);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const isSearchKey = ref.current.bindings.composerSearchPromptHistory.some((binding) => matchesShortcutBinding(event.nativeEvent, binding));
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (isSaveAsTemplateKey(event.nativeEvent)) {
      event.preventDefault();
      const match = matches[index];
      if (match !== undefined && ref.current.onSaveAsTemplate) {
        setOpen(false);
        ref.current.onSaveAsTemplate(match);
      }
    } else if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      setPreviewOpen((value) => !value);
    } else if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      const result = results[index];
      if (result && ref.current.openPromptHistoryChat?.(result)) setOpen(false);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const match = matches[index];
      setOpen(false);
      if (match !== undefined) replaceComposerText(editor, match, HISTORY_NAVIGATION_UPDATE_TAG);
      editor.focus();
    } else if (hasScopes && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const position = PROMPT_HISTORY_SCOPES.indexOf(scope);
      const step = event.key === "ArrowRight" ? 1 : -1;
      changeScope(PROMPT_HISTORY_SCOPES[(position + step + PROMPT_HISTORY_SCOPES.length) % PROMPT_HISTORY_SCOPES.length]!);
    } else if (event.key === "ArrowUp" || isSearchKey) {
      event.preventDefault();
      setIndex((value) => Math.min(value + 1, Math.max(0, matches.length - 1)));
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setIndex((value) => Math.max(0, value - 1));
    }
  };
  if (!open) return null;
  const selected = results[index];
  const detail = selected ? ref.current.describePromptHistoryHit?.(selected) : undefined;
  return (
    <div
      className="absolute bottom-full left-0 z-30 mb-2 w-full rounded-lg border border-popover-border bg-menu p-2 text-ui-sm text-foreground shadow-md"
      data-testid="composer-history-search"
    >
      <input
        ref={inputRef}
        aria-label="Search prompt history"
        aria-controls="composer-history-search-results"
        className="w-full rounded-md border border-input-border bg-transparent px-2 py-1 text-ui-sm outline-none"
        placeholder="Search prompt history"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setIndex(0);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      />
      {hasScopes ? (
        <div role="group" aria-label="History scope" className="mt-1 flex gap-1" data-testid="composer-history-scopes">
          {PROMPT_HISTORY_SCOPES.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={scope === value}
              className={`rounded px-2 py-0.5 ${scope === value ? "bg-menu-hover font-medium" : "text-foreground-subtle"}`}
              onMouseDown={(event) => {
                event.preventDefault();
                changeScope(value);
              }}
            >
              {SCOPE_LABELS[value]}
            </button>
          ))}
        </div>
      ) : null}
      <ul id="composer-history-search-results" role="listbox" aria-label="Matching prompts" className="mt-1 max-h-48 overflow-y-auto">
        {results.length === 0 ? (
          <li className="px-2 py-1 text-foreground-subtle">{query.trim() ? "No matches" : "No earlier prompts"}</li>
        ) : (
          results.map((result, position) => (
            <li
              key={`${position}-${result.text}`}
              role="option"
              aria-selected={position === index}
              className={`truncate rounded px-2 py-1 ${position === index ? "bg-menu-hover" : ""}`}
              title={result.text}
              onMouseDown={(event) => {
                event.preventDefault();
                setOpen(false);
                replaceComposerText(editor, result.text, HISTORY_NAVIGATION_UPDATE_TAG);
                editor.focus();
              }}
            >
              <HighlightedText text={result.text} indices={result.indices} />
            </li>
          ))
        )}
      </ul>
      {previewOpen && selected ? (
        <div className="mt-1 rounded-md border border-border p-2" data-testid="composer-history-preview">
          <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words">{selected.text}</div>
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 text-foreground-subtle">
            <dt>Chat</dt>
            <dd>{detail?.chat ?? (selected.taskId ? "Unknown chat" : "Not recorded")}</dd>
            <dt>Workspace</dt>
            <dd>{detail?.workspace ?? (selected.workspacePath || "Not recorded")}</dd>
            <dt>Sent</dt>
            <dd>{selected.sentAt ? new Date(selected.sentAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "Time not recorded"}</dd>
          </dl>
        </div>
      ) : null}
      <div className="mt-1 text-foreground-subtlest">
        Up or Ctrl+R: older · Down: newer · Enter inserts · Tab previews{hasScopes ? " · Alt+←/→ scope" : ""}
        {ref.current.openPromptHistoryChat ? " · Shift+Enter opens the chat" : ""} · {isAppleKeyboardPlatform() ? "Cmd" : "Ctrl"}+S saves as template · Esc cancels
      </div>
    </div>
  );
}
