// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rendered before/after review of a changed Markdown file (specs/review-and-diff.md, "Rendered
// Markdown diff"). Blocks come from the pure model in @orvlet/shared; each block is drawn by the
// regular Markdown preview, inserted and deleted ones marked, unchanged runs folded.
import { useMemo, useState } from "react";
import { diffMarkdownBlocks, diffMarkdownWords, markdownFoldLabel, type GitDiffResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { MarkdownPreviewContent } from "@/previewPaneMarkdownContent.js";

export function isMarkdownDiffPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

function Block({ text, mark }: { text: string; mark?: "insert" | "delete" }) {
  const tone =
    mark === "insert"
      ? "border-l-2 border-success bg-success/10"
      : mark === "delete"
        ? "border-l-2 border-destructive bg-destructive/10 line-through decoration-destructive/40"
        : "";
  return (
    <div className={`px-3 py-1 ${tone}`} data-markdown-diff-block={mark ?? "equal"}>
      <MarkdownPreviewContent content={text} />
    </div>
  );
}

/** The words that changed inside a changed block: deleted words struck through, inserted ones highlighted. */
function WordMarks({ before, after }: { before: string; after: string }) {
  const segments = useMemo(() => diffMarkdownWords(before, after), [before, after]);
  return (
    <p className="whitespace-pre-wrap px-3 py-1 text-ui-sm text-foreground-subtle" data-testid="markdown-diff-words">
      {segments.map((segment, index) =>
        segment.kind === "insert" ? (
          <ins key={index} className="bg-success/20 no-underline">{segment.text}</ins>
        ) : segment.kind === "delete" ? (
          <del key={index} className="bg-destructive/20">{segment.text}</del>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </p>
  );
}

export function GitPaneMarkdownDiff({ before, after }: { before: string; after: string }) {
  const items = useMemo(() => diffMarkdownBlocks(before, after), [before, after]);
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set());
  return (
    <div className="w-full min-w-0 bg-background" data-testid="markdown-rendered-diff">
      {items.map((item, index) => {
        if (item.kind === "equal") return <Block key={index} text={item.text} />;
        if (item.kind === "insert") return <Block key={index} text={item.text} mark="insert" />;
        if (item.kind === "delete") return <Block key={index} text={item.text} mark="delete" />;
        if (item.kind === "change") {
          return (
            <div key={index}>
              <Block text={item.before} mark="delete" />
              <Block text={item.after} mark="insert" />
              <WordMarks before={item.before} after={item.after} />
            </div>
          );
        }
        return opened.has(index) ? (
          <div key={index}>
            {item.blocks.map((text, blockIndex) => (
              <Block key={blockIndex} text={text} />
            ))}
          </div>
        ) : (
          <div key={index} className="px-3 py-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="markdown-diff-fold"
              onClick={() => setOpened(new Set([...opened, index]))}
            >
              {markdownFoldLabel(item)}
            </Button>
          </div>
        );
      })}
    </div>
  );
}

export interface MarkdownDiffState {
  available: boolean;
  rendered: boolean;
  toggle: () => void;
  before: string;
  after: string;
}

/** Whether a card can offer the rendered diff (a Markdown file with both versions) and its toggle. */
export function useMarkdownDiffState(path: string, diff: GitDiffResult | null): MarkdownDiffState {
  const [rendered, setRendered] = useState(false);
  const available = isMarkdownDiffPath(path) && diff?.availability === "patch" && diff.afterContent !== null;
  return {
    available,
    rendered: available && rendered,
    toggle: () => setRendered((value) => !value),
    before: diff?.beforeContent ?? "",
    after: diff?.afterContent ?? "",
  };
}

export function GitPaneMarkdownDiffBar({ state }: { state: MarkdownDiffState }) {
  return (
    <>
      <div className="flex justify-end px-3 py-1">
        <Button type="button" variant="ghost" size="sm" aria-pressed={state.rendered} data-testid="markdown-diff-toggle" onClick={state.toggle}>
          {state.rendered ? "Raw diff" : "Rendered diff"}
        </Button>
      </div>
      {state.rendered ? <GitPaneMarkdownDiff before={state.before} after={state.after} /> : null}
    </>
  );
}
