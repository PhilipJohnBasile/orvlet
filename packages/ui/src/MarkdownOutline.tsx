// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { extractMarkdownHeadings } from "@orvlet/shared";
import { useMemo, useState, type RefObject } from "react";
import { scrollBehavior } from "./hooks/usePrefersReducedMotion.js";

/** Scrolls the Nth heading element rendered inside `root` into view. */
export function scrollToRenderedHeading(root: HTMLElement | null, index: number): boolean {
  const heading = root?.querySelectorAll("h1, h2, h3, h4, h5, h6")[index];
  if (!heading) return false;
  heading.scrollIntoView({ block: "start", behavior: scrollBehavior() });
  return true;
}

/** A collapsible, clickable outline of a Markdown preview's headings. Hidden when there are fewer than two. */
export function MarkdownOutline({ content, previewRef }: { content: string; previewRef: RefObject<HTMLElement | null> }) {
  const headings = useMemo(() => extractMarkdownHeadings(content), [content]);
  const [open, setOpen] = useState(false);
  if (headings.length < 2) return null;
  const topLevel = Math.min(...headings.map((heading) => heading.level));
  return (
    <nav aria-label="Document outline" className="border-b border-border px-4 py-1 text-ui-sm" data-testid="markdown-outline">
      <button
        type="button"
        className="text-foreground-subtle hover:text-foreground"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "Hide outline" : `Outline (${headings.length})`}
      </button>
      {open ? (
        <ul className="mt-1 max-h-60 space-y-0.5 overflow-auto">
          {headings.map((heading) => (
            <li key={heading.index} style={{ paddingLeft: `${(heading.level - topLevel) * 12}px` }}>
              <button
                type="button"
                className="w-full truncate text-left text-foreground hover:underline"
                data-testid="markdown-outline-item"
                onClick={() => scrollToRenderedHeading(previewRef.current, heading.index)}
              >
                {heading.text}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </nav>
  );
}
