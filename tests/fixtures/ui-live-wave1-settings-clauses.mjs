// Settings lazy groups (#3495), shortcut override persistence (#3473), and offline/egress reload
// transitions (#3466, #3467) clauses executed inside the Wave 1 single-launch Electron session.
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assert, waitFor } from "./trd-real-app-common.mjs";

export async function runWave1SettingsAndReloadClauses({ page, clause, shot, fixture, savingsBeforeReload }) {
  // Electron loads production renderer assets over file://, which PerformanceResourceTiming skips.
  // CDP Debugger.scriptParsed observes every actual ES module chunk parsed by V8 in the renderer.
  const cdp = await page.context().newCDPSession(page);
  const parsedChunks = new Set();
  cdp.on("Debugger.scriptParsed", ({ url }) => {
    if (!url || !/\.js(?:\?|$)/u.test(url)) return;
    const base = url.split("?")[0].split("/").pop();
    if (base) parsedChunks.add(base);
  });
  await cdp.send("Debugger.enable");
  const hasChunk = (prefix) => [...parsedChunks].some((name) => name.startsWith(`${prefix}-`));
  const matchingChunk = (prefix) => [...parsedChunks].find((name) => name.startsWith(`${prefix}-`)) ?? null;

  const chunksBeforeSettings = parsedChunks.size;

  await clause(3495, "Settings opens with <= 12 groups and does NOT eagerly load heavy lazy section chunks", async () => {
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-page").waitFor({ timeout: 15_000 });
    await delay(400);
    const navButtons = await page.locator('[data-testid^="settings-section-nav-"]').count();
    const deferredTargets = [
      "ShortcutSettingsSection",
      "PrivacyNetworkSection",
      "ModelProviderSection",
      "LocalModelsSection",
      "SubagentsSection",
      "DataStorageSection",
    ];
    const eagerlyLoaded = deferredTargets.filter((prefix) => hasChunk(prefix));
    await shot("row3495-settings-initial");
    assert.ok(navButtons > 0 && navButtons <= 12, `expected 1..12 Settings groups/pages, got ${navButtons}`);
    assert.ok(hasChunk("SettingsPage"), "SettingsPage chunk must be parsed by V8 when Settings opens");
    assert.deepEqual(eagerlyLoaded, [], `expected lazy chunks NOT loaded at Settings open, found: ${JSON.stringify(eagerlyLoaded)}`);
    return {
      navButtons,
      beforeCount: chunksBeforeSettings,
      atOpenCount: parsedChunks.size,
      settingsPageChunk: matchingChunk("SettingsPage"),
      eagerlyLoaded,
    };
  });

  await clause(3495, "lazy section chunks load on demand when navigated by keyboard and focus stays intact without jumping", async () => {
    const keyboardNav = page.getByTestId("settings-section-nav-keyboard");
    await keyboardNav.focus();
    await keyboardNav.press("Enter");
    await page.getByTestId("settings-shortcuts-section").waitFor({ timeout: 15_000 });
    const focusedAfterKeyboardLoad = await keyboardNav.evaluate((el) => document.activeElement === el);
    const shortcutChunk = await waitFor(() => matchingChunk("ShortcutSettingsSection") || false, "ShortcutSettingsSection chunk", 10_000);

    const privacyNav = page.getByTestId("settings-section-nav-privacy");
    await privacyNav.focus();
    await privacyNav.press("Enter");
    await page.getByTestId("settings-offline-mode-switch").waitFor({ timeout: 15_000 });
    const focusedAfterPrivacyLoad = await privacyNav.evaluate((el) => document.activeElement === el);
    const privacyChunk = await waitFor(() => matchingChunk("PrivacyNetworkSection") || false, "PrivacyNetworkSection chunk", 10_000);

    await shot("row3495-lazy-loaded-privacy");
    assert.equal(focusedAfterKeyboardLoad, true, "focus jumped off keyboard nav button during lazy Suspense load");
    assert.equal(focusedAfterPrivacyLoad, true, "focus jumped off privacy nav button during lazy Suspense load");
    return { shortcutChunk, privacyChunk, focusedAfterKeyboardLoad, focusedAfterPrivacyLoad };
  });

  await clause(3495, "cross-group search (All settings index and Models sidebar filter) resolves and opens lazy sections", async () => {
    await page.getByTestId("settings-index-open").click();
    const indexSearch = page.getByTestId("settings-index-search");
    await indexSearch.waitFor({ timeout: 10_000 });
    await indexSearch.fill("subagents");
    const subagentsRow = page.getByTestId("settings-index-row-subagents");
    await subagentsRow.waitFor({ timeout: 10_000 });
    await subagentsRow.click();
    const subagentsChunk = await waitFor(() => matchingChunk("SubagentsSection") || false, "SubagentsSection lazy chunk", 15_000);
    await shot("row3495-search-subagents");

    await page.getByTestId("settings-back-button").click();
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-open-model-providers").click();
    const filterInput = page.getByTestId("settings-sidebar-filter");
    await filterInput.waitFor({ timeout: 15_000 });
    const modelProviderChunk = await waitFor(() => matchingChunk("ModelProviderSection") || false, "ModelProviderSection lazy chunk", 15_000);
    await filterInput.fill("local");
    const localNav = page.getByTestId("settings-section-nav-localModels");
    await localNav.waitFor({ timeout: 10_000 });
    await localNav.click();
    const localModelsChunk = await waitFor(() => matchingChunk("LocalModelsSection") || false, "LocalModelsSection lazy chunk", 15_000);
    const visibleSelectsInSettings = await page.evaluate(() =>
      Array.from(document.querySelectorAll("select")).filter((el) => el.getAttribute("aria-hidden") !== "true").length,
    );
    assert.equal(visibleSelectsInSettings, 0, `raw <select> found inside Settings: ${visibleSelectsInSettings}`);
    await shot("row3495-sidebar-filter-local-models");
    await cdp.detach().catch(() => {});
    return { subagentsChunk, modelProviderChunk, localModelsChunk, visibleSelectsInSettings };
  });

  await clause(3473, "custom shortcut override persists across reload and Reset All restores defaults", async () => {
    await page.getByTestId("settings-back-button").click();
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-keyboard").click();
    await page.getByTestId("settings-shortcuts-section").waitFor({ timeout: 15_000 });

    const settingsFile = join(fixture.home, ".orvlet/v2/setting.json");
    const editBtn = page.locator('[data-testid^="settings-shortcut-edit-"]').filter({ visible: true }).first();
    const editTestId = await editBtn.getAttribute("data-testid");
    const commandId = editTestId?.replace(/^settings-shortcut-edit-/u, "").replace(/-(?:\d+|unassigned)$/u, "") ?? "";
    assert.ok(commandId, `could not determine commandId from ${editTestId}`);

    await editBtn.click();
    await delay(150);
    await page.keyboard.press("Control+Alt+Shift+KeyJ");
    await waitFor(async () => {
      const raw = JSON.parse(await readFile(settingsFile, "utf8"));
      return Array.isArray(raw.shortcutBindings?.[commandId]) && raw.shortcutBindings[commandId].length > 0;
    }, `persisted shortcut override for ${commandId}`, 10_000);
    const savedAfterRecord = JSON.parse(await readFile(settingsFile, "utf8")).shortcutBindings;
    await shot("row3473-shortcut-recorded");

    await page.reload();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-keyboard").click();
    await page.getByTestId("settings-shortcuts-section").waitFor({ timeout: 15_000 });
    const resetBtn = page.getByTestId("settings-shortcut-reset-all");
    await waitFor(async () => !(await resetBtn.isDisabled()), "Reset all button enabled after reload", 10_000);
    assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")).shortcutBindings, savedAfterRecord, "override changed after reload");

    await resetBtn.click();
    const confirmBtn = page.getByTestId("confirm-dialog-confirm");
    await confirmBtn.waitFor({ timeout: 5_000 });
    await confirmBtn.click();
    await waitFor(async () => {
      const raw = JSON.parse(await readFile(settingsFile, "utf8"));
      return Object.keys(raw.shortcutBindings ?? {}).length === 0;
    }, "shortcut overrides cleared on reset all", 10_000);
    await shot("row3473-shortcut-reset");
    return { commandId, recorded: savedAfterRecord[commandId] };
  });

  await clause(3466, "enabling Work Offline + Network Audit Log transitions badge to Verified Zero Egress", async () => {
    await page.getByTestId("settings-section-nav-privacy").click();
    const offlineSwitch = page.getByTestId("settings-offline-mode-switch");
    const auditSwitch = page.getByTestId("settings-network-audit-switch");
    await offlineSwitch.waitFor({ timeout: 15_000 });
    if ((await offlineSwitch.getAttribute("aria-checked")) !== "true") await offlineSwitch.click();
    if ((await auditSwitch.getAttribute("aria-checked")) !== "true") await auditSwitch.click();
    await delay(400);
    await page.getByTestId("settings-back-button").click();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 15_000 });

    await page.getByTestId("workspace-council-drawer-toggle").click();
    await page.getByTestId("workbench-council-drawer").waitFor({ timeout: 10_000 });
    await page.getByTestId("workbench-tab-egress-savings").click();
    const badge = page.getByTestId("zero-egress-badge");
    await waitFor(
      async () => (await badge.getAttribute("data-egress-state")) === "verified_zero_egress",
      "verified_zero_egress badge state",
      20_000,
    );
    const label = (await page.getByTestId("zero-egress-state-label").innerText()).trim();
    const outbound = (await page.getByTestId("zero-egress-outbound-count").innerText()).trim();
    await shot("row3466-verified-zero-egress");
    return { state: "verified_zero_egress", label, outbound };
  });

  await clause(3467, "cumulative local cloud savings persist across reload with Work Offline enabled", async () => {
    await page.reload();
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    await page.getByTestId("workspace-council-drawer-toggle").click();
    await page.getByTestId("workbench-council-drawer").waitFor({ timeout: 10_000 });
    await page.getByTestId("workbench-tab-egress-savings").click();
    await page.getByTestId("cloud-savings-meter").waitFor({ timeout: 20_000 });
    const cumulativeAfterReload = (await page.getByTestId("cloud-savings-cumulative-usd").innerText()).trim();
    await shot("row3467-savings-after-offline-reload");
    assert.notEqual(cumulativeAfterReload, "$0.00", "cumulative savings lost after offline reload");
    return { beforeReload: savingsBeforeReload, cumulativeAfterReload };
  });

  await clause(3466, "an allowed non-loopback audit record transitions badge to Egress Observed", async () => {
    const auditFile = join(fixture.home, ".orvlet/v2/network-audit.jsonl");
    const entry = {
      time: Date.now() + 1000,
      process: "orvlet-host",
      pid: process.pid,
      host: "api.example.invalid",
      port: 443,
      decision: "allowed",
    };
    await appendFile(auditFile, `${JSON.stringify(entry)}\n`);
    const badge = page.getByTestId("zero-egress-badge");
    await waitFor(
      async () => (await badge.getAttribute("data-egress-state")) === "egress_observed",
      "egress_observed badge state after audit entry",
      20_000,
    );
    const label = (await page.getByTestId("zero-egress-state-label").innerText()).trim();
    const outbound = (await page.getByTestId("zero-egress-outbound-count").innerText()).trim();
    await shot("row3466-egress-observed");
    return { state: "egress_observed", label, outbound };
  });
}
