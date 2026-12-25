// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/sectionRows.test.tsx
// Flat settings rows (DESIGN.md "Page shell"): SectionRows is one outer container without a border or card fill, and
// its rows are separated by hairline dividers. Subagents is the first settings section converted to it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SectionRow, SectionRows } from "../page-shell.js";

function slotClass(html: string, slot: string): string {
  const match = new RegExp(`<[a-z0-9]+ data-slot="${slot}" class="([^"]*)"`, "u").exec(html);
  return match?.[1] ?? "";
}

const BORDER_OR_FILL = /(^|\s)(border|border-[a-z-]+|border-y|border-t|border-b|ring-1|shadow[a-z-]*|bg-card|bg-surface|bg-muted|rounded-[a-z0-9]+)(\s|$)/u;

test("SectionRows renders one borderless, unfilled container with hairline-separated rows", () => {
  const html = renderToStaticMarkup(
    <SectionRows title="Heading" actions={<button type="button">Act</button>}>
      <SectionRow>One</SectionRow>
      <SectionRow>Two</SectionRow>
      <SectionRow>Three</SectionRow>
    </SectionRows>,
  );
  assert.equal(html.match(/data-slot="section-rows"/gu)?.length, 1, "exactly one outer container");
  const outer = slotClass(html, "section-rows");
  assert.notEqual(outer, "");
  assert.doesNotMatch(outer, BORDER_OR_FILL, "outer container has no border, ring, shadow, fill or radius");

  const body = slotClass(html, "section-rows-body");
  assert.match(body, /(^|\s)divide-y(\s|$)/u, "rows are separated by a divider");
  assert.match(body, /(^|\s)divide-border(\s|$)/u, "the divider uses the border token");
  assert.doesNotMatch(body, BORDER_OR_FILL, "no rule above the first row or below the last");

  assert.equal(html.match(/data-slot="section-row"/gu)?.length, 3);
  assert.doesNotMatch(slotClass(html, "section-row"), BORDER_OR_FILL, "a row is not a card");
  assert.match(html, /<h3[^>]*>Heading<\/h3>/u);
});

test("SectionRows without heading or actions renders only the rows", () => {
  const html = renderToStaticMarkup(
    <SectionRows>
      <SectionRow>Only</SectionRow>
    </SectionRows>,
  );
  assert.doesNotMatch(html, /<h3/u);
  assert.match(html, /data-slot="section-rows-body"/u);
});

test("Subagents settings use flat rows instead of nested bordered boxes", async () => {
  const source = await readFile(new URL("../../../settings/SubagentsSection.tsx", import.meta.url), "utf8");
  assert.match(source, /<SectionRows\b/u, "the form and agent lists use SectionRows");
  const form = /<form onSubmit=\{handleSubmit\} className="([^"]*)"/u.exec(source)?.[1];
  assert.ok(form !== undefined, "form found");
  assert.doesNotMatch(form, BORDER_OR_FILL, "the form is not a bordered box");
  assert.doesNotMatch(source, /h-px bg-border/u, "no hand-drawn row dividers");
  assert.doesNotMatch(source, /rounded-lg border border-border bg-card/u, "no bordered cards nested in the form");
  // Ratchet: 16 lines carried a bare `border` token before the conversion; the rest are controls (inputs, checkbox,
  // colour picker) whose borders are an owner decision. Lower this number when more go; never raise it.
  const bareBorderLines = source.split("\n").filter((line) => /\bborder\b(?!-)/u.test(line)).length;
  assert.ok(bareBorderLines <= 8, `bare border lines: ${bareBorderLines} (baseline 8)`);
});
