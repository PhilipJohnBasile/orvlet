import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_ENGINE_COMPARATORS, managedEngineIdSchema } from "../packages/shared/src/managed-engine-installs.ts";
import { checkOfficialEngineRelease } from "../packages/desktop/src/main/managedEngines/managedEngineUpdates.ts";
import { inventoryExternalEngines } from "../packages/desktop/src/main/managedEngines/externalEngineInventory.ts";
import { checkExternalRelease, externalUpdatePreview } from "../packages/desktop/src/main/managedEngines/externalEngineUpdates.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

const commit = "61f6d51643a2cf8b3ed868dcb4bcda176ae578ec";
const cli = "splash-1.7.0-arm64-macos26.tar.gz";
const dmg = "Splash-1.7.0.dmg";
const asset = (name: string, digest = "a".repeat(64)) => ({ name, browser_download_url: `https://github.com/incoai/splash/releases/download/1.7.0/${name}`, digest: `sha256:${digest}` });
const release = { id: 448616662, tag_name: "1.7.0", name: "Splash 1.7.0", draft: false, prerelease: false, published_at: "2026-11-17T12:42:53Z", html_url: "https://github.com/incoai/splash/releases/tag/1.7.0", assets: [asset(cli), asset(dmg, "b".repeat(64))] };
function official(value = release): typeof fetch {
  return (async input => {
    const url = String(input);
    assert.ok(url.startsWith("https://api.github.com/repos/incoai/splash/"));
    return new Response(JSON.stringify(url.includes("/commits/") ? { sha: commit } : url.includes("?per_page=") ? [value] : value));
  }) as typeof fetch;
}
test("Splash is discoverable without granting a managed recipe, and checks distinct official CLI/app artifacts", async () => {
  const entry = MANAGED_ENGINE_COMPARATORS.find(row => row.id === "splash")!;
  assert.equal(entry.managedState, "recipe-pending");
  assert.match(entry.upstreamPlatforms, /M3.*26\.4/u);
  assert.equal(managedEngineIdSchema.safeParse("splash").success, false);
  for (const [id, name, digest] of [["splash", cli, "a"], ["splash-app", dmg, "b"]]) {
    const checked = await checkOfficialEngineRelease(id!, undefined, official());
    assert.equal(checked.state, "checked");
    assert.equal(checked.latest?.tag, "1.7.0");
    assert.equal(checked.latest?.commit, commit);
    assert.equal(checked.latest?.artifacts?.[0]?.sha256, digest!.repeat(64));
    assert.ok(checked.latest?.artifacts?.[0]?.url.endsWith(name!));
    assert.equal(checked.resolvedRevision, undefined);
  }
  assert.equal((await checkOfficialEngineRelease("splash", undefined, official(), "nightly")).state, "no-release");
});
test("Splash refuses missing, duplicate, foreign or unchecksummed product artifacts", async () => {
  for (const assets of [[], [asset(cli), asset(cli)], [{ ...asset(cli), digest: undefined }], [{ ...asset(cli), browser_download_url: "https://example.invalid/splash.tar.gz" }], [asset(dmg)]]) {
    assert.equal((await checkOfficialEngineRelease("splash", undefined, official({ ...release, assets } as typeof release))).state, "error");
  }
  assert.equal((await checkOfficialEngineRelease("splash", undefined, official({ ...release, html_url: "https://github.com/other/splash/releases/tag/1.7.0" }))).state, "error");
});
test("Homebrew Splash CLI, retained keg and desktop remain separate; only the named active owner previews", async t => {
  const home = await mkdtemp(join(tmpdir(), "splash-owner-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const brew = join(home, "brew/bin/brew"), apps = join(home, "Applications");
  await mkdir(join(home, "brew/bin"), { recursive: true }); await writeFile(brew, "metadata placeholder");
  await mkdir(join(apps, "Splash.app/Contents"), { recursive: true }); await writeFile(join(apps, "Splash.app/Contents/Info.plist"), "fixture");
  const calls: string[][] = [];
  const run = async (argv: readonly string[]) => {
    calls.push([...argv]);
    if (argv[0] === "/usr/bin/plutil") return "1.6.1";
    if (argv.includes("--dry-run")) return "Upgrade incoai/tap/splash 1.6.1 -> 1.7.0";
    assert.equal(argv[1], "info");
    return JSON.stringify({ formulae: [{ name: "splash", full_name: "incoai/tap/splash", versions: { stable: "1.7.0" }, installed: [{ version: "1.6.0" }, { version: "1.6.1" }], linked_keg: "1.6.1", dependencies: [] }], casks: [{ token: "splash-app", full_token: "incoai/tap/splash-app", version: "1.7.0", installed: "1.6.1", artifacts: [{ app: ["Splash.app"] }, { uninstall: { quit: "ai.inco.splash" } }] }] });
  };
  const inventory = await inventoryExternalEngines({ home, brewPaths: [brew], appsRoot: apps, pythonRoots: [], run });
  assert.deepEqual(inventory.errors, []); assert.equal(inventory.copies.length, 3);
  assert.equal(new Set(inventory.copies.map(row => row.installId)).size, 3);
  const active = inventory.copies.find(row => row.engine === "splash" && row.tool)!;
  const checked = await checkExternalRelease(active, "stable", official(), new AbortController().signal);
  assert.equal(checked.updateAvailable, true);
  const preview = await externalUpdatePreview(checked, "fixture-token", run);
  assert.deepEqual(preview.commands, [[brew, "upgrade", "--formula", "incoai/tap/splash"]]);
  assert.ok(calls.every(argv => argv[1] !== "upgrade" || argv.includes("--dry-run")));
  const kept = inventory.copies.find(row => row.name.includes("retained"))!;
  assert.equal((await checkExternalRelease(kept, "stable", official(), new AbortController().signal)).updateAvailable, false);
  const app = inventory.copies.find(row => row.engine === "splash-app")!;
  assert.equal(app.location, join(apps, "Splash.app"));
  assert.equal(app.tool, undefined); // Scripted cask cannot pass the existing app-only owner gate.
  const appCheck = await checkExternalRelease(app, "stable", official(), new AbortController().signal);
  assert.equal(appCheck.release?.latest?.artifacts?.[0]?.sha256, "b".repeat(64));
  assert.equal(appCheck.updateAvailable, false);
});
test("existing manager owns Splash checks and channels; status never fetches and install remains refused", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "splash-manager-"))); t.after(() => rm(root, { recursive: true, force: true }));
  let requests = 0;
  const manager = createManagedEngineManager({ root, recipes: [], logger: { info() {}, warn() {} }, fetchImpl: (async (...args) => { requests++; return official()(...args); }) as typeof fetch });
  t.after(() => manager.dispose()); await manager.start();
  const before = (await manager.status()).updates!.rows.find(row => row.id === "splash")!;
  assert.equal(before.state, "unchecked"); assert.equal(requests, 0);
  await manager.setReleaseChannel({ engine: "splash", channel: "nightly" });
  assert.equal((await manager.status()).updates!.rows.find(row => row.id === "splash")!.channel, "nightly");
  await manager.setReleaseChannel({ engine: "splash", channel: "stable" });
  await manager.checkForUpdates();
  assert.equal((await manager.status()).updates!.rows.find(row => row.id === "splash")!.latest?.tag, "1.7.0");
  await assert.rejects(manager.install({ engine: "splash", revision: commit }), /resolved official release or a retained revision/u);
});
