// Default marketplaces real-app proof (specs/plugin-sources.md, "Default marketplaces"; owner decision 2026-11-09).
// In the real Electron app on a fresh disposable profile (the scripted loopback model answers nothing here;
// the only network is the catalog fetch of the default sources from GitHub, which this fixture allows):
//   1. Work offline on, fresh profile: opening the Plugin Marketplace shows the 8 default sources labelled
//      Default and "not loaded (offline)", says catalogs are not loaded while offline, and nothing was fetched
//      (no catalog on disk, no connection-log entry, Refresh fetches nothing either).
//   2. Work offline turned off: opening the marketplace fetches each default one at a time with visible
//      status; each fetch is a connection-log entry (github.com:443 and the repository); nothing installs.
//   3. Remove one default, relaunch the app: it stays removed (and the loaded ones are not fetched again).
//   4. Restore default marketplaces: it comes back (no request is made).
//   5. Relaunch with Work offline on: the restored source shows not loaded (offline) and nothing is fetched.
//   6. Relaunch online: opening the marketplace fetches the restored source.
// Run: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/default-marketplaces-real-app.mjs --out <dir>
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runRealApp, waitFor } from "./trd-real-app-common.mjs";
import { launchDesktop, quitDesktop } from "./desktop-acceptance-helpers.mjs";

const NAME = "default-marketplaces";
const DEFAULT_IDS = [
  "anthropic-agent-skills",
  "claude-plugins-official",
  "cloudflare",
  "huggingface-skills",
  "knowledge-work-plugins",
  "skills",
  "supabase-agent-skills",
  "trailofbits",
];
const DEFAULT_REPOS = {
  "anthropic-agent-skills": "anthropics/skills",
  "claude-plugins-official": "anthropics/claude-plugins-official",
  cloudflare: "cloudflare/skills",
  "huggingface-skills": "huggingface/skills",
  "knowledge-work-plugins": "anthropics/knowledge-work-plugins",
  skills: "microsoft/skills",
  "supabase-agent-skills": "supabase/agent-skills",
  trailofbits: "trailofbits/skills",
};
const SETTLE_TIMEOUT = 360_000;

await runRealApp({
  name: NAME,
  scope: "Source Electron app on a fresh disposable profile: default marketplaces are registered without a request, fetched only when the marketplace opens (never under Work offline), removals stay removed across a relaunch and Restore brings them back",
  settings: { offlineMode: true },
  async run({ app: firstApp, page: firstPage, fixture, check, report }) {
    let app = firstApp;
    let page = firstPage;
    const home = fixture.home;
    // The first window is gone after a relaunch, so screenshots always use the current page.
    const snap = (name) => page.screenshot({ path: join(report.directory, `${name}.png`), timeout: 10_000 });
    const auditFile = join(home, ".orvlet", "v2", "network-audit.jsonl");

    async function findPluginStorage() {
      const base = join(home, ".orvlet");
      const candidates = [join(base, "cli", "plugins"), join(base, "plugins")];
      for (const candidate of candidates) {
        if (existsSync(join(candidate, "known_marketplaces.json"))) return candidate;
      }
      return candidates[0];
    }
    async function knownRecords() {
      const storage = await findPluginStorage();
      const file = join(storage, "known_marketplaces.json");
      if (!existsSync(file)) return { records: [], defaults: undefined };
      const parsed = JSON.parse(await readFile(file, "utf8"));
      return { records: parsed.marketplaces ?? [], defaults: parsed.defaults };
    }
    async function catalogDirectories() {
      const storage = await findPluginStorage();
      return (await readdir(join(storage, "marketplaces")).catch(() => [])).filter((name) => !name.startsWith(".") && name !== "orvlet-plugins-official");
    }
    async function installedPluginCount() {
      const storage = await findPluginStorage();
      const file = join(storage, "installed_plugins.json");
      if (!existsSync(file)) return 0;
      const parsed = JSON.parse(await readFile(file, "utf8"));
      const plugins = parsed.plugins;
      return Array.isArray(plugins) ? plugins.length : Object.keys(plugins ?? {}).length;
    }
    async function marketplaceAuditEntries() {
      const text = await readFile(auditFile, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => typeof entry.marketplace === "string");
    }
    async function setOfflineSetting(offline) {
      const file = join(home, ".orvlet", "v2", "setting.json");
      const current = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...current, offlineMode: offline }));
    }
    async function relaunch(offline) {
      await quitDesktop(app).catch(() => {});
      await setOfflineSetting(offline);
      ({ app, page } = await launchDesktop(fixture, `Orvlet ${NAME}`, { onApp: (started) => { app = started; } }));
      page.on("pageerror", (error) => report.errors.push(error.message));
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1500, 1000));
    }
    async function openStore() {
      if ((await page.getByTestId("plugin-store-root").count()) === 0) {
        await page.getByTestId("sidebar-destination-plugins").click();
      }
      await page.getByTestId("plugin-store-root").waitFor({ timeout: 60_000 });
      await page.getByTestId("default-marketplace-status").waitFor({ timeout: 60_000 });
    }
    async function leaveStore() {
      const back = page.getByTestId("settings-back-button");
      if (await back.count()) await back.first().evaluate((element) => element.click());
      else await page.getByTestId("task-new-button").first().click();
      await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
    }
    async function statuses() {
      return page.getByTestId("default-marketplace-status-row").evaluateAll((rows) =>
        rows.map((row) => ({ id: row.getAttribute("data-marketplace-id"), state: row.getAttribute("data-state"), text: row.textContent })),
      );
    }
    async function settled() {
      await waitFor(async () => {
        const rows = await statuses();
        return rows.length > 0 && rows.every((row) => row.state === "ready" || row.state === "failed");
      }, "every default source to settle", SETTLE_TIMEOUT);
      return statuses();
    }
    async function openSources() {
      await page.getByTestId("plugin-store-sources-open").click();
      await page.getByTestId("plugin-store-sources-dialog").waitFor();
    }
    async function closeSources() {
      await page.keyboard.press("Escape");
      await page.getByTestId("plugin-store-sources-dialog").waitFor({ state: "detached", timeout: 30_000 });
    }
    async function setOfflineInUi(offline) {
      await leaveStore();
      await page.getByTestId("task-settings-button").click();
      await page.getByTestId("settings-section-nav-privacy").click();
      const toggle = page.getByTestId("settings-offline-mode-switch");
      await toggle.waitFor({ timeout: 30_000 });
      const checked = (await toggle.getAttribute("aria-checked")) === "true" || (await toggle.getAttribute("data-state")) === "checked";
      if (checked !== offline) await toggle.click();
      await waitFor(async () => {
        const state = JSON.parse(await readFile(join(home, ".orvlet", "v2", "setting.json"), "utf8"));
        return (state.offlineMode === true) === offline;
      }, `Work offline saved as ${offline}`, 30_000);
    }

    // 1. Fresh profile, Work offline on: defaults appear, nothing is fetched.
    assert.ok(!existsSync(join(await findPluginStorage(), "marketplaces")) || (await catalogDirectories()).length === 0, "a fresh profile has no catalog on disk");
    report.registeredBeforeOpeningTheMarketplace = (await knownRecords()).records.length;
    await openStore();
    const offlineRows = await statuses();
    assert.deepEqual(offlineRows.map((row) => row.id).sort(), [...DEFAULT_IDS].sort(), "all 8 defaults are listed before any fetch");
    assert.ok(offlineRows.every((row) => row.state === "offline"), `every default shows not loaded (offline): ${JSON.stringify(offlineRows)}`);
    const panelText = await page.getByTestId("default-marketplace-status").innerText();
    assert.match(panelText, /Catalogs are not loaded while Work offline is on/u);
    await snap("01-offline-defaults");
    await openSources();
    assert.equal(await page.getByTestId("plugin-store-source-default-badge").count(), 8, "each default is labelled Default");
    await snap("02-offline-sources");
    await closeSources();
    await page.getByTestId("plugin-store-refresh").click();
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const offlineRecords = await knownRecords();
    assert.equal(offlineRecords.records.length, 8);
    assert.ok(offlineRecords.records.every((record) => record.isDefault === true && record.lastUpdated === undefined && !record.lastRefreshFailure), "registered as Default, no catalog, no stored failure");
    assert.equal(offlineRecords.defaults?.migrated, 1);
    assert.deepEqual(await catalogDirectories(), [], "no catalog was written while offline");
    assert.deepEqual(await marketplaceAuditEntries(), [], "no connection-log entry for a catalog fetch while offline");
    assert.ok((await statuses()).every((row) => row.state === "offline"), "Refresh while offline still fetches nothing");
    await check("Fresh profile, Work offline on: the marketplace lists the 8 default sources labelled Default, says catalogs are not loaded while offline, and neither opening it nor Refresh fetched anything (no catalog on disk, no connection-log entry, no stored failure)");

    // 2. Work offline off: opening the marketplace fetches the defaults, visibly, one at a time.
    await setOfflineInUi(false);
    await leaveStore();
    await openStore();
    await waitFor(async () => (await statuses()).some((row) => row.state === "fetching" || row.state === "ready" || row.state === "failed"), "a default to start fetching", 120_000);
    await snap("03-fetching");
    const settledRows = await settled();
    await snap("04-settled");
    const ready = settledRows.filter((row) => row.state === "ready");
    const failed = settledRows.filter((row) => row.state === "failed");
    report.defaultFetchResult = { ready: ready.map((row) => row.id), failed: failed.map((row) => ({ id: row.id, text: row.text })) };
    assert.ok(ready.length >= 1, `at least one default catalog loaded: ${JSON.stringify(settledRows)}`);
    const loaded = await knownRecords();
    assert.ok(ready.every((row) => loaded.records.find((record) => record.id === row.id)?.pluginCount > 0), "each ready source has a plugin count");
    const catalogs = await catalogDirectories();
    for (const row of ready) assert.ok(catalogs.includes(row.id), `the catalog of ${row.id} is on disk`);
    const entries = await marketplaceAuditEntries();
    assert.ok(entries.length >= 8, `one connection-log entry per fetch: ${entries.length}`);
    for (const entry of entries) {
      assert.equal(entry.host, "github.com");
      assert.equal(entry.port, 443);
      assert.equal(entry.decision, "allowed");
    }
    assert.deepEqual([...new Set(entries.map((entry) => entry.marketplace))].sort(), Object.values(DEFAULT_REPOS).sort(), "every default repository was logged");
    assert.equal(await installedPluginCount(), 0, "nothing was installed");
    await check(`Work offline off, opening the marketplace fetched the defaults one at a time with visible status (${ready.length} ready, ${failed.length} failed with a reason); each fetch is a connection-log entry (github.com:443 plus the repository); nothing installed`, { ready: ready.map((row) => row.id), failed: failed.map((row) => row.id) });
    const failedRepos = new Set(failed.map((row) => DEFAULT_REPOS[row.id]));
    let logBefore = (await marketplaceAuditEntries()).length;
    // A source that failed is tried again each time the marketplace opens; loaded ones never are.
    async function assertOnlyFailedRetried(since, label) {
      const fresh = (await marketplaceAuditEntries()).slice(since);
      for (const entry of fresh) assert.ok(failedRepos.has(entry.marketplace), `${label}: ${entry.marketplace} was fetched although its catalog was loaded`);
    }

    // 3. Remove one default and relaunch: it stays removed.
    await openSources();
    const removeId = "trailofbits";
    await page.locator(`[data-testid='plugin-store-source-remove'][data-marketplace-id='${removeId}']`).click();
    await waitFor(async () => (await page.locator(`[data-testid='plugin-store-source-row'][data-marketplace-id='${removeId}']`).count()) === 0, "the removed source row to disappear", 60_000);
    await closeSources();
    assert.deepEqual((await knownRecords()).defaults?.removed, [removeId]);
    await relaunch(false);
    await openStore();
    await waitFor(async () => (await statuses()).length === 7, "7 default rows after the relaunch", 60_000);
    assert.ok(!(await statuses()).some((row) => row.id === removeId), "the removed default did not come back");
    assert.ok(!(await knownRecords()).records.some((record) => record.id === removeId));
    await waitFor(async () => (await statuses()).every((row) => row.state === "ready" || row.state === "failed"), "the relaunched marketplace to settle", SETTLE_TIMEOUT);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await assertOnlyFailedRetried(logBefore, "after the relaunch");
    logBefore = (await marketplaceAuditEntries()).length;
    await snap("05-removed-after-relaunch");
    await check("A removed default (trailofbits) stayed removed after relaunching the app, and the already loaded catalogs were not fetched again");

    // 4. Restore brings it back, without a request.
    await openSources();
    await page.getByTestId("plugin-store-restore-default-marketplaces").click();
    await page.locator(`[data-testid='plugin-store-source-row'][data-marketplace-id='${removeId}']`).waitFor({ timeout: 60_000 });
    const restoredText = await page.getByTestId("plugin-store-restore-default-marketplaces-result").innerText();
    assert.match(restoredText, /Restored 1 default marketplace/u);
    assert.equal(await page.locator(`[data-testid='plugin-store-source-row'][data-marketplace-id='${removeId}'] [data-testid='plugin-store-source-default-badge']`).count(), 1);
    await snap("06-restored");
    await closeSources();
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.equal((await marketplaceAuditEntries()).length, logBefore, "restoring made no request");
    const restoredRecord = (await knownRecords()).records.find((record) => record.id === removeId);
    assert.ok(restoredRecord && restoredRecord.isDefault === true && restoredRecord.lastUpdated === undefined);
    assert.deepEqual((await knownRecords()).defaults?.removed, []);
    await check("Restore default marketplaces brought trailofbits back as a Default source with no catalog and made no request");

    // 5. Relaunch with Work offline on: the restored source is not fetched.
    await relaunch(true);
    await openStore();
    await waitFor(async () => (await statuses()).find((row) => row.id === removeId)?.state === "offline", "the restored source to show not loaded (offline)", 60_000);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    assert.equal((await marketplaceAuditEntries()).length, logBefore, "nothing was fetched while offline");
    await snap("07-offline-restored");
    await check("Relaunched with Work offline on, the restored default shows not loaded (offline) and opening the marketplace fetched nothing");

    // 6. Relaunch online: opening the marketplace fetches the restored source.
    await relaunch(false);
    await openStore();
    await waitFor(async () => (await statuses()).find((row) => row.id === removeId)?.state === "ready" || (await statuses()).find((row) => row.id === removeId)?.state === "failed", "the restored source to settle", SETTLE_TIMEOUT);
    const finalRow = (await statuses()).find((row) => row.id === removeId);
    report.restoredFetchState = finalRow?.state;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const fresh = (await marketplaceAuditEntries()).slice(logBefore);
    assert.ok(fresh.some((entry) => entry.marketplace === DEFAULT_REPOS[removeId]), "the restored source was fetched and logged");
    for (const entry of fresh) assert.ok(entry.marketplace === DEFAULT_REPOS[removeId] || failedRepos.has(entry.marketplace), `unexpected fetch ${entry.marketplace}`);
    await snap("08-restored-fetched");
    await check(`Relaunched online, opening the marketplace fetched only the restored source (${finalRow?.state}) and logged it`);
    await quitDesktop(app).catch(() => {});
  },
});
