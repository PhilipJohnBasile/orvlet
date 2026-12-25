// Run with: pnpm exec tsx --test tests/macos-widgets-packaging.row1665.test.ts
// Row 1665 (specs/macos-widgets.md, "Provider limits" and "Packaging"): provider-reported limits
// become widget limits without estimation and merge newest-first across windows; the summary schema
// carries them; the afterSign step embeds on macOS with a configured app group (production Orvlet
// ships LK32373PQQ.dev.orvlet.widgets; Preview stays null), merges the group into the app's
// entitlements without weakening hardened-runtime policy, and runs in electron-builder after App Intents.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { windowTaskMenuSummarySchema } from "../packages/shared/src/desktopNativeEdges.ts";
import {
  buildWidgetSnapshot,
  mergeWidgetLimits,
  providerLimitsFromRateLimits,
} from "../packages/shared/src/widget-snapshot.ts";
import {
  isWidgetAppGroup,
  mergeAppGroupEntitlements,
  resolveWidgetExtensionStep,
  widgetExtensionEntitlements,
} from "../packages/desktop/scripts/widget-extension-packaging.mjs";
import { desktopProductIdentities } from "../packages/desktop/scripts/desktop-product-identity.mjs";

const observedAt = "2026-10-20T12:00:00.000Z";

test("provider limits keep the most constrained reported window and never estimate", () => {
  const limits = providerLimitsFromRateLimits([
    {
      providerId: "anthropic",
      credentialRef: "cred-secret-ref",
      observedAt,
      httpStatus: 200,
      windows: [
        { name: "requests", limit: 100, remaining: 80, resetAt: "2026-10-20T12:01:00.000Z" },
        { name: "tokens", limit: 1000, remaining: 150, resetAt: "2026-10-20T12:05:00.000Z" },
      ],
    },
    // Only a reset time: no percentage is invented.
    { providerId: "openai", observedAt, httpStatus: 429, windows: [{ name: "requests", resetAt: "2026-10-20T13:00:00.000Z" }] },
    // Nothing usable: no limit+remaining and no reset.
    { providerId: "local", observedAt, httpStatus: 200, windows: [{ name: "requests", remaining: 5 }] },
  ]);
  assert.deepEqual(limits, [
    { provider: "anthropic", label: "tokens", remainingPercent: 15, resetsAt: "2026-10-20T12:05:00.000Z", observedAt },
    { provider: "openai", label: "requests", resetsAt: "2026-10-20T13:00:00.000Z", observedAt },
  ]);
  assert.ok(!JSON.stringify(limits).includes("cred-secret-ref"), "no credential reference is copied");
});

test("the window summary carries limits; Main merges newest-first, most constrained first, at most four", () => {
  const older = { provider: "anthropic", label: "tokens", remainingPercent: 50, observedAt: "2026-10-20T11:00:00.000Z" };
  const newer = { provider: "anthropic", label: "tokens", remainingPercent: 15, resetsAt: "2026-10-20T12:05:00.000Z", observedAt };
  const summary = windowTaskMenuSummarySchema.parse({ waiting: [], running: [], unread: [], recent: [], limits: [older] });
  assert.equal(summary.limits?.length, 1);
  assert.equal(windowTaskMenuSummarySchema.safeParse({ waiting: [], running: [], unread: [], recent: [] }).success, true);
  const merged = mergeWidgetLimits([
    summary.limits,
    [newer, { provider: "openai", label: "requests", resetsAt: "2026-10-20T13:00:00.000Z", observedAt }],
    [
      { provider: "b", label: "x", remainingPercent: 70, observedAt },
      { provider: "c", label: "y", remainingPercent: 90, observedAt },
      { provider: "d", label: "z", remainingPercent: 95, observedAt },
    ],
    undefined,
  ]);
  assert.deepEqual(merged, [
    { provider: "anthropic", label: "tokens", remainingPercent: 15, resetsAt: "2026-10-20T12:05:00.000Z" },
    { provider: "b", label: "x", remainingPercent: 70 },
    { provider: "c", label: "y", remainingPercent: 90 },
    { provider: "d", label: "z", remainingPercent: 95 },
  ]);
  // The writer's snapshot accepts the merged list as is.
  const snapshot = buildWidgetSnapshot({
    summary: { waiting: [], running: [], unread: [], recent: [] },
    limits: merged,
    locked: false,
    now: new Date(observedAt),
  });
  assert.equal(snapshot.limits.length, 4);
  assert.equal(snapshot.limits[0]?.resetsAt, "2026-10-20T12:05:00.000Z");
});

test("the afterSign step embeds only on macOS with a valid configured app group", () => {
  assert.equal(resolveWidgetExtensionStep({ electronPlatformName: "linux", env: {} }).embed, false);
  const none = resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: {}, configuredAppGroup: null });
  assert.equal(none.embed, false);
  assert.match(none.reason, /owner step/u);
  assert.equal(resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_WIDGET_EXTENSION: "0" }, configuredAppGroup: "LK32373PQQ.dev.orvlet.app" }).embed, false);
  assert.deepEqual(resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: {}, configuredAppGroup: "LK32373PQQ.dev.orvlet.app" }), {
    embed: true,
    reason: null,
    appGroup: "LK32373PQQ.dev.orvlet.app",
  });
  assert.equal(
    resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_WIDGET_APP_GROUP: "group.dev.orvlet.local" }, configuredAppGroup: null }).appGroup,
    "group.dev.orvlet.local",
  );
  assert.throws(() => resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_WIDGET_APP_GROUP: "not a group" } }));
  assert.throws(() => resolveWidgetExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_WIDGET_EXTENSION: "yes" } }));
  assert.equal(isWidgetAppGroup("group.dev.orvlet.app"), true);
  assert.equal(isWidgetAppGroup("dev.orvlet.app"), false);
});

test("production identity ships the team-prefixed widget app group while preview stays isolated", () => {
  assert.equal(desktopProductIdentities.production.widgetAppGroup, "LK32373PQQ.dev.orvlet.widgets");
  assert.equal(isWidgetAppGroup(desktopProductIdentities.production.widgetAppGroup), true);
  assert.deepEqual(
    resolveWidgetExtensionStep({
      electronPlatformName: "darwin",
      env: {},
      configuredAppGroup: desktopProductIdentities.production.widgetAppGroup,
    }),
    { embed: true, reason: null, appGroup: "LK32373PQQ.dev.orvlet.widgets" },
  );
  assert.equal(desktopProductIdentities.preview.widgetAppGroup, null);
  assert.equal(
    resolveWidgetExtensionStep({
      electronPlatformName: "darwin",
      env: {},
      configuredAppGroup: desktopProductIdentities.preview.widgetAppGroup,
    }).embed,
    false,
  );
});

test("entitlements: the extension gets sandbox + the group; the app keeps its entitlements and gains the group once", async (t) => {
  const extension = await widgetExtensionEntitlements("LK32373PQQ.dev.orvlet.widgets");
  assert.match(extension, /com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/u);
  assert.match(extension, /<string>LK32373PQQ\.dev\.orvlet\.widgets<\/string>/u);
  for (const forbidden of [
    "com.apple.security.cs.allow-dyld-environment-variables",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.network.client",
    "com.apple.security.network.server",
  ]) {
    assert.equal(extension.includes(forbidden), false, `extension must not carry ${forbidden}`);
  }

  const baseMain = await readFile("packages/desktop/build/entitlements.mac.plist", "utf8");
  const mergedMain = mergeAppGroupEntitlements(baseMain, "LK32373PQQ.dev.orvlet.widgets");
  assert.match(mergedMain, /com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\/>/u);
  assert.match(mergedMain, /com\.apple\.security\.cs\.allow-unsigned-executable-memory<\/key>\s*<true\/>/u);
  assert.match(
    mergedMain,
    /application-groups<\/key>\s*<array>\s*<string>LK32373PQQ\.dev\.orvlet\.widgets<\/string>\s*<\/array>/u,
  );
  for (const forbidden of [
    "com.apple.security.cs.allow-dyld-environment-variables",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.device.camera",
    "com.apple.security.personal-information.location",
    "com.apple.security.personal-information.photos-library",
  ]) {
    assert.equal(mergedMain.includes(forbidden), false, `merged main plist must not carry ${forbidden}`);
  }
  if (process.platform === "darwin") {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-widget-entitlements-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const mergedPath = join(dir, "merged.plist");
    await writeFile(mergedPath, mergedMain);
    execFileSync("/usr/bin/plutil", ["-lint", mergedPath], { encoding: "utf8" });
    const parsed = JSON.parse(
      execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", mergedPath], { encoding: "utf8" }),
    ) as Record<string, unknown>;
    assert.deepEqual(parsed["com.apple.security.application-groups"], ["LK32373PQQ.dev.orvlet.widgets"]);
  }

  assert.equal(
    mergeAppGroupEntitlements(mergedMain, "LK32373PQQ.dev.orvlet.widgets").match(/LK32373PQQ\.dev\.orvlet\.widgets/gu)?.length,
    1,
  );
  const second = mergeAppGroupEntitlements(mergedMain, "group.dev.orvlet.other");
  assert.match(second, /<string>LK32373PQQ\.dev\.orvlet\.widgets<\/string>\s*<string>group\.dev\.orvlet\.other<\/string>/u);
  assert.match(mergeAppGroupEntitlements("", "group.dev.orvlet.app"), /<string>group\.dev\.orvlet\.app<\/string>/u);
});

test("electron-builder runs the widget step in afterSign, after the App Intents step", async () => {
  const config = await readFile("packages/desktop/electron-builder.config.js", "utf8");
  const afterSign = config.slice(config.indexOf("afterSign:"));
  const intents = afterSign.indexOf("embedAndSignShortcutsExtension(");
  const widgets = afterSign.indexOf("embedWidgetExtensionAfterSign(");
  assert.ok(intents > 0 && widgets > intents);
  assert.match(afterSign.slice(widgets, widgets + 400), /configuredAppGroup: desktopProductIdentity\.widgetAppGroup/u);
});
