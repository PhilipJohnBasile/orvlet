import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DatabaseStartupState } from "@orvlet/shared/database-startup";
import {
  LIVE_SHELL_REVEAL_TIMEOUT_MS,
  STARTUP_SHELL_SNAPSHOT_MAX_AGE_MS,
  isAllowedStartupShellClassToken,
  parseStartupShellSnapshot,
  shouldRevealLiveShell,
  type StartupShellSnapshot,
} from "../src/lib/startupShellSnapshot.js";
import {
  MIGRATION_PROGRESS_DELAY_MS,
  shouldShowDatabaseStartupScreen,
} from "../src/lib/databaseStartupScreen.js";
import { StartupShell } from "../src/root/StartupShell.js";
import { GlobalDatabaseStartupLoading } from "../src/root/GlobalDatabaseStartupLoading.js";

const NOW = 1_800_000_000_000;

function snapshot(overrides: Partial<StartupShellSnapshot> = {}): StartupShellSnapshot {
  return {
    version: 1,
    savedAt: NOW - 1_000,
    platform: "mac",
    sidebar: {
      widthPx: 264,
      items: [
        { kind: "text", x: 30, y: 290, w: 90, h: 20, text: "Projects", classes: ["text-ui-sm", "text-foreground-subtlest"] },
        { kind: "fill", x: 8, y: 330, w: 240, h: 32, classes: ["bg-card-selected", "rounded-lg"] },
        { kind: "text", x: 60, y: 336, w: 120, h: 20, text: "beta-web", classes: ["text-ui-base", "truncate"] },
        {
          kind: "icon",
          x: 30,
          y: 338,
          w: 16,
          h: 16,
          viewBox: "0 0 24 24",
          strokeWidth: 1.5,
          shapes: [{ tag: "path", attrs: { d: "M3 7v10a2 2 0 0 0 2 2h14" } }],
        },
      ],
    },
    frame: {
      rect: { left: 268, top: 4, right: 4, bottom: 4 },
      classes: ["bg-background", "rounded-xl", "border", "border-border"],
      header: [],
      composer: {
        centerX: 0.5,
        width: 720,
        height: 176,
        topRatio: 0.55,
        classes: ["rounded-2xl", "border", "bg-card"],
        items: [{ kind: "text", x: 30, y: 20, w: 60, h: 20, text: "main", classes: ["text-ui-base"] }],
        input: { x: 16, y: 60, w: 680, h: 40 },
      },
    },
    ...overrides,
  };
}

const context = { now: NOW, platform: "mac" as const };

test("a valid cached shell round-trips through storage validation", () => {
  const parsed = parseStartupShellSnapshot(JSON.stringify(snapshot()), context);
  assert.ok(parsed);
  assert.equal(parsed.sidebar?.widthPx, 264);
  assert.deepEqual(
    parsed.sidebar?.items.filter((item) => item.kind === "text").map((item) => item.text),
    ["Projects", "beta-web"],
  );
  assert.equal(parsed.frame?.composer?.topRatio, 0.55);
  assert.deepEqual(parsed.frame?.composer?.input, { x: 16, y: 60, w: 680, h: 40 });
});

test("stale, foreign, future or malformed snapshots fall back to the skeleton", () => {
  assert.equal(parseStartupShellSnapshot(null, context), null);
  assert.equal(parseStartupShellSnapshot("{not json", context), null);
  assert.equal(parseStartupShellSnapshot(JSON.stringify({ ...snapshot(), version: 2 }), context), null);
  assert.equal(
    parseStartupShellSnapshot(
      JSON.stringify(snapshot({ savedAt: NOW - STARTUP_SHELL_SNAPSHOT_MAX_AGE_MS - 1 })),
      context,
    ),
    null,
  );
  assert.equal(parseStartupShellSnapshot(JSON.stringify(snapshot({ savedAt: NOW + 3_600_000 })), context), null);
  assert.equal(parseStartupShellSnapshot(JSON.stringify(snapshot({ platform: "web" })), context), null);
  assert.equal(parseStartupShellSnapshot("x".repeat(600_000), context), null);
});

test("only design-system tokens and plain icon geometry survive validation", () => {
  for (const token of ["text-ui-base", "font-medium", "text-foreground-subtle", "bg-card-selected", "rounded-lg", "border-border", "truncate"]) {
    assert.ok(isAllowedStartupShellClassToken(token), token);
  }
  for (const token of ["text-[13px]", "text-sm", "bg-[url(https://x)]", "fixed", "hidden", "onclick", "after:content-['x']"]) {
    assert.ok(!isAllowedStartupShellClassToken(token), token);
  }
  const hostile = snapshot({
    sidebar: {
      widthPx: 264,
      items: [
        { kind: "text", x: 0, y: 0, w: 10, h: 10, text: "ok", classes: ["text-[40px]", "text-ui-base", "fixed"] },
        {
          kind: "icon",
          x: 0,
          y: 0,
          w: 16,
          h: 16,
          viewBox: "0 0 24 24",
          shapes: [
            { tag: "path", attrs: { d: "M1 1L2 2", onload: "alert(1)", style: "x" } },
            { tag: "path", attrs: { d: "javascript:alert(1)" } },
            { tag: "script" as never, attrs: { d: "M0 0" } },
          ],
        },
        { kind: "text", x: 0, y: 0, w: -5, h: 10, text: "negative width" },
        { kind: "text", x: 0, y: 0, w: 10, h: 10, text: "   " },
        { kind: "other" as never, x: 0, y: 0, w: 10, h: 10 },
      ],
    },
  });
  const parsed = parseStartupShellSnapshot(JSON.stringify(hostile), context);
  assert.ok(parsed?.sidebar);
  assert.equal(parsed.sidebar.items.length, 2);
  assert.deepEqual(parsed.sidebar.items[0]?.classes, ["text-ui-base"]);
  const icon = parsed.sidebar.items[1];
  assert.equal(icon?.kind, "icon");
  assert.deepEqual(
    icon?.shapes?.map((shape) => [shape.tag, shape.attrs]),
    [["path", { d: "M1 1L2 2" }], ["path", {}]],
  );
});

test("the cached shell covers the live shell until its sidebar and composer have filled in", () => {
  const base = { elapsedMs: 50, composerMounted: false, workspaceSurfaceAbsent: false, sidebarLoading: true };
  assert.equal(shouldRevealLiveShell(base), false);
  assert.equal(shouldRevealLiveShell({ ...base, composerMounted: true }), false, "sidebar still loading");
  assert.equal(shouldRevealLiveShell({ ...base, sidebarLoading: false }), false, "composer not mounted");
  assert.equal(shouldRevealLiveShell({ ...base, composerMounted: true, sidebarLoading: false }), true);
  assert.equal(shouldRevealLiveShell({ ...base, workspaceSurfaceAbsent: true }), true, "settings only");
  assert.equal(
    shouldRevealLiveShell({ ...base, elapsedMs: LIVE_SHELL_REVEAL_TIMEOUT_MS }),
    true,
    "a stuck live shell is revealed so it can show its own progress or error",
  );
});

function databaseState(overrides: Partial<DatabaseStartupState>): DatabaseStartupState {
  return {
    schemaVersion: 1,
    startupId: "startup",
    attemptId: "attempt-1",
    sequence: 1,
    startedAt: NOW,
    updatedAt: NOW,
    phase: "preparing_session_storage",
    disk: [],
    ...overrides,
  } as DatabaseStartupState;
}

test("storage failures always show the actionable screen; short migrations keep the shell", () => {
  assert.equal(shouldShowDatabaseStartupScreen(null, NOW), false);
  assert.equal(shouldShowDatabaseStartupScreen(databaseState({}), NOW + 10_000), false);
  assert.equal(
    shouldShowDatabaseStartupScreen(databaseState({ phase: "failed", errorCode: "checksum_mismatch" }), NOW),
    true,
  );
  const migrating = databaseState({ migration: { kind: "upgrade", executedCount: 1, committedCount: 0 } });
  assert.equal(shouldShowDatabaseStartupScreen(migrating, NOW + MIGRATION_PROGRESS_DELAY_MS - 1), false);
  assert.equal(shouldShowDatabaseStartupScreen(migrating, NOW + MIGRATION_PROGRESS_DELAY_MS), true);
});

function renderStartupMarkup(element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(element);
}

test("silent storage preparation renders the full-bleed Orvlet chrome without IntlProvider, scraped fragments, or floating-card mismatch", () => {
  const html = renderStartupMarkup(
    createElement(GlobalDatabaseStartupLoading, {
      state: databaseState({}),
      onRetry: () => undefined,
      onCopy: async () => undefined,
      onExit: () => undefined,
      shell: createElement(StartupShell, { snapshot: snapshot(), isMacDesktop: true }),
    }),
  );
  assert.match(html, /data-testid="startup-shell"/);
  assert.match(html, /data-workspace-shell="true"/);
  assert.match(html, /data-startup-shell="cached"/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /data-startup-shell-sidebar="true"/);
  assert.match(html, /border-r border-border bg-sidebar/);
  assert.match(html, /style="width:264px"/);
  assert.match(html, /data-window-bar="true"/);
  assert.match(html, /h-10[^"]*border-b border-border/);
  assert.match(html, /data-startup-shell-stage="true"/);
  assert.match(html, /data-startup-shell-composer="true"/);
  assert.match(html, /data-startup-shell-status-bar="true"/);
  // The status bar keeps its 1px top hairline; the sidebar footer strip has none, like the live sidebar (DESIGN.md "Sidebar").
  assert.match(html, /data-startup-shell-status-bar="true" class="[^"]*h-9[^"]*border-t border-border/);
  const sidebarFooter = /data-startup-shell-sidebar-footer="true" class="([^"]*)"/.exec(html)?.[1];
  assert.ok(sidebarFooter !== undefined, "the sidebar footer strip is painted");
  assert.match(sidebarFooter, /\bh-9\b/);
  assert.doesNotMatch(sidebarFooter, /\bborder-/);
  // The stage shows one heading line, like the live draft heading, with no kicker line above it.
  assert.equal((html.match(/data-startup-shell-heading="true"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /h-3 w-40 rounded-full/);
  assert.match(html, /data-testid="database-startup-silent"/);
  assert.doesNotMatch(html, /data-testid="root-startup-loading"/);
  // Never paint scraped raw DOM fragments, retired floating-window chrome, or opacity-50 "Starting…" copy.
  assert.doesNotMatch(html, /beta-web/);
  assert.doesNotMatch(html, /Starting…/);
  assert.doesNotMatch(html, /rounded-xl border border-border bg-background/);
  assert.doesNotMatch(html, /opacity-50/);
});

test("a storage failure replaces the shell with a clear, actionable screen", () => {
  const html = renderStartupMarkup(
    createElement(GlobalDatabaseStartupLoading, {
      state: databaseState({ phase: "failed", failedPhase: "preparing_session_storage", errorCode: "checksum_mismatch" }),
      onRetry: () => undefined,
      onCopy: async () => undefined,
      onExit: () => undefined,
      shell: createElement(StartupShell, { snapshot: snapshot(), isMacDesktop: true }),
    }),
  );
  assert.doesNotMatch(html, /data-testid="startup-shell"/);
  assert.match(html, /role="alert"/);
  assert.match(html, /data-error-code="checksum_mismatch"/);
  assert.match(html, /Startup preparation failed/);
  assert.match(html, /Exit/);
  assert.match(html, /Copy diagnostics/);
});

test("without a cached shell the first start shows full-bleed neutral chrome and never invents names", () => {
  const html = renderStartupMarkup(createElement(StartupShell, { snapshot: null, isMacDesktop: true }));
  assert.match(html, /data-startup-shell="skeleton"/);
  assert.match(html, /data-startup-shell-sidebar="true"/);
  assert.match(html, /data-window-bar="true"/);
  assert.match(html, /data-startup-shell-status-bar="true"/);
  assert.doesNotMatch(html, /beta-web|Projects|Starting…/);
});

test("full-bleed StartupShell and desktop index.html share Light, Dim, and Dark backdrop and frosted-chrome rules", () => {
  const css = readFileSync(new URL("../src/appearance-preferences.css", import.meta.url), "utf8");
  assert.match(css, /\[data-startup-shell-status-bar="true"\]/);
  assert.match(css, /html\.dark[^\n]*\[data-startup-shell-status-bar="true"\]/);
  assert.match(css, /html\.theme-orvlet-dim[^\n]*\[data-startup-shell-status-bar="true"\]/);
  assert.match(css, /\[data-testid="startup-shell"\] \[data-startup-shell-sidebar="true"\]/);
  assert.match(css, /html\.dark[^\n]*\[data-testid="startup-shell"\] \[data-startup-shell-sidebar="true"\]/);
  assert.match(css, /html\.theme-orvlet-dim[^\n]*\[data-testid="startup-shell"\] \[data-startup-shell-sidebar="true"\]/);
  assert.match(css, /\[data-testid="startup-shell"\] \[data-startup-shell-frame="true"\]/);

  const html = readFileSync(new URL("../../desktop/src/renderer/index.html", import.meta.url), "utf8");
  assert.match(html, /html\.dark\s*\{\s*background:\s*var\(--color-background,\s*#0a0a0b\)/);
  assert.match(html, /html\.theme-orvlet-dim:not\(\[data-app-background="image"\]\)/);
  assert.match(html, /--theme-stage-backdrop/);
});
