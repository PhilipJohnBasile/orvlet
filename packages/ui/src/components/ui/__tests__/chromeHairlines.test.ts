// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/chromeHairlines.test.ts
// Calm retune, chrome hairlines (DESIGN.md "Status line" and "Sidebar"): the status bar separates items with space,
// not vertical rules; the app sidebar is one tonal surface with no rule under its top spacer, above the destinations
// block or above the footer; stacked settings groups draw one rule between them; and the Skills, Automations, Plugins
// and Hooks settings sections (Hooks through HooksList) use flat rows instead of bordered or filled boxes.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const src = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), "utf8");

test("the status bar has no vertical separators and spaces its items with gap-3", async () => {
  const source = await src("status-bar/WorkspaceStatusBar.tsx");
  assert.doesNotMatch(source, /\bw-px\b/u, "no 1px vertical rules between status items");
  const rows = source.match(/className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden"/gu) ?? [];
  assert.equal(rows.length, 2, "both leading item rows (with and without a task) use gap-3");
  assert.match(source, /className="flex shrink-0 items-center gap-3"/u, "the trailing item row uses gap-3");
  const bars = source.match(/@container\/status-bar[^"]*border-t border-border/gu) ?? [];
  assert.equal(bars.length, 2, "the 1px top hairline stays on both bar variants");
});

test("the app sidebar draws no hairline under its top spacer, above the destinations or above the footer", async () => {
  const sidebar = await src("WorkspaceSidebar.tsx");
  assert.match(sidebar, /<div className="h-10 shrink-0" \/>/u, "the top spacer is plain");
  assert.doesNotMatch(sidebar, /h-10 shrink-0 border-b/u);
  const destinations = /className="([^"]*)"\s*data-testid="sidebar-destinations"/u.exec(sidebar)?.[1];
  assert.ok(destinations !== undefined, "destinations block found");
  assert.doesNotMatch(destinations, /\bborder-/u, "the destinations block has no rule above it");
  assert.match(destinations, /\bpt-3\b/u, "space separates the destinations from the task list");

  const footer = await src("WorkspaceSidebarFooter.tsx");
  const footerClass = /<footer className=\{cn\("([^"]*)"/u.exec(footer)?.[1];
  assert.ok(footerClass !== undefined, "footer found");
  assert.doesNotMatch(footerClass, /\bborder-/u, "the footer draws no top rule");
});

test("a settings group draws only a top rule, so stacked groups never double the line", async () => {
  const source = await src("settings/SettingsPageParts.tsx");
  const group = /data-slot="settings-group" className="([^"]*)"/u.exec(source)?.[1];
  assert.ok(group !== undefined, "settings group found");
  assert.match(group, /(^|\s)border-t border-border(\s|$)/u);
  assert.doesNotMatch(group, /\bborder-y\b|\bborder-b\b/u);
});

const FLAT_SECTIONS = ["SkillsSection", "AutomationsSection", "PluginsSection", "HooksSection", "HooksList"] as const;
// A bare `border` class token (not `border-t`, `border-border` …) inside a class string.
const BARE_BORDER = /(^|[" ])border( |")/u;
// Tinted status banners (warning, error) keep their tint; they are not decorative boxes.
const TINTED_BANNER = /\b(bg-destructive\/|bg-amber-500\/)/u;

for (const name of FLAT_SECTIONS) {
  test(`${name} has no bordered boxes or filled list panels`, async () => {
    const source = await src(`settings/${name}.tsx`);
    const offending = source
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//") && BARE_BORDER.test(line) && !TINTED_BANNER.test(line));
    assert.deepEqual(offending, [], "only tinted warning or error banners may carry a bare border");
    assert.doesNotMatch(source, /h-px bg-border/u, "no hand-drawn row dividers");
    assert.doesNotMatch(source, /rounded-xl bg-surface/u, "no filled panel around a list");
    assert.doesNotMatch(source, /border border-card-border bg-card/u, "no bordered card boxes");
    assert.doesNotMatch(source, /hidden h-4 w-px bg-border/u, "no decorative vertical rule in the header");
  });
}

test("Skills, Automations, Plugins and Hooks lay their lists out as SectionRows", async () => {
  // HooksSection renders its rows through HooksList.
  for (const name of ["SkillsSection", "AutomationsSection", "PluginsSection", "HooksList"]) {
    const source = await src(`settings/${name}.tsx`);
    assert.match(source, /from "@\/components\/ui\/page-shell\.js"/u, `${name} imports the flat-rows primitive`);
    assert.match(source, /<SectionRows\b/u, `${name} renders SectionRows`);
  }
});
