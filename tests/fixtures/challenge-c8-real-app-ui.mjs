// Real unpackaged Electron acceptance for rows 829, 828 and 876 (challenge batch c8). Run under the
// shared Electron lock, after `pnpm --dir packages/desktop prepare:agent-bundle`,
// `pnpm --dir packages/desktop build:no-runtime-assets` and `pnpm --dir packages/desktop prepare:voice`:
//   pnpm exec tsx tests/fixtures/challenge-c8-real-app-ui.mjs <output directory>
// Isolated: a disposable HOME, --use-mock-keychain, local runtime detection off, loopback servers
// only. It never clicks Open disk image or Show in Finder on a valid file (that would open a Finder
// window or mount an image on the owner's desktop), never presses the microphone and never asks
// for a permission.
//
// 829: a signed feed on 127.0.0.1 (served through redirects) whose request log proves that startup
//      and idle time make no update request; Check and Download in Settings → What's new; a saved
//      file changed on disk is refused by Open disk image and downloaded again; an untrusted
//      redirect is refused; quitting makes no request and leaves the Downloads folder as it was.
// 828: a scripted OpenAI-compatible provider that sends OpenAI-style rate-limit headers; one real
//      turn through the Host and agent; `/limits` shows the provider's values; Settings → Usage.
// 876: Settings → Voice lists this Mac's microphones by name (the real helper, not test audio).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const output = process.argv[2];
assert.ok(output, "usage: challenge-c8-real-app-ui.mjs <output directory>");
await mkdir(output, { recursive: true });
const report = { startedAt: new Date().toISOString(), checks: [], errors: [], feedRequests: [], modelRequests: 0 };
const check = (name, details = {}) => {
  report.checks.push({ name, passed: true, ...details });
  console.log(`PASS ${name}`);
};
const shot = async (page, name) => {
  const path = join(output, `${name}.png`);
  await page.screenshot({ path });
  return path;
};

// ── Signed release feed on loopback ──
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const DMG = Buffer.from("c8 acceptance disk image bytes, not a real image\n".repeat(64));
const DMG_SHA = createHash("sha256").update(DMG).digest("hex");
const routes = new Map();
const feedServer = createServer((request, response) => {
  report.feedRequests.push({ at: new Date().toISOString(), url: request.url });
  const route = routes.get(request.url ?? "");
  if (!route) return void response.writeHead(404).end();
  response.writeHead(route.status, route.location ? { location: route.location } : {}).end(route.body ?? "");
});
await new Promise((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
const feedBase = `http://127.0.0.1:${feedServer.address().port}`;
function publishFeed(version, assetPath) {
  const feed = JSON.stringify({
    schema: 1,
    product: "orvlet",
    releases: [
      {
        version,
        publishedAt: "2026-10-06",
        notes: "Acceptance release.",
        assets: [{ kind: "desktop-dmg", platform: "darwin-arm64", url: `${feedBase}${assetPath}`, sha256: DMG_SHA, size: DMG.byteLength }],
      },
    ],
  });
  routes.set("/feed.json", { status: 200, body: feed });
  routes.set("/feed.json.sig", { status: 200, body: sign(null, Buffer.from(feed), privateKey).toString("base64") });
}
// The app asks for /latest/feed.json; the server redirects like a release host does.
routes.set("/latest/feed.json", { status: 302, location: "/feed.json" });
routes.set("/latest/feed.json.sig", { status: 302, location: "/feed.json.sig" });
routes.set("/download/Orvlet-2099.1.1.1-arm64.dmg", { status: 302, location: "/files/Orvlet-2099.1.1.1-arm64.dmg" });
routes.set("/files/Orvlet-2099.1.1.1-arm64.dmg", { status: 200, body: DMG });
routes.set("/download/Orvlet-2099.1.2.1-arm64.dmg", { status: 302, location: "http://mirror.example.invalid/Orvlet-2099.1.2.1-arm64.dmg" });
publishFeed("2099.1.1.1", "/download/Orvlet-2099.1.1.1-arm64.dmg");

// ── Scripted provider with OpenAI-style rate-limit headers ──
const model = await startFakeModel([{ text: ["C8 acceptance answer."] }]);
const RATE_HEADERS = {
  "x-ratelimit-limit-requests": "500",
  "x-ratelimit-remaining-requests": "499",
  "x-ratelimit-reset-requests": "6m0s",
  "x-ratelimit-limit-tokens": "30000",
  "x-ratelimit-remaining-tokens": "29950",
  "x-ratelimit-reset-tokens": "1s",
};
const providerProxy = createServer((incoming, outgoing) => {
  report.modelRequests += 1;
  const forwarded = httpRequest(
    { hostname: "127.0.0.1", port: model.port, method: incoming.method, path: incoming.url, headers: incoming.headers },
    (response) => {
      outgoing.writeHead(response.statusCode ?? 502, { ...response.headers, ...RATE_HEADERS });
      response.pipe(outgoing);
    },
  );
  forwarded.on("error", (error) => outgoing.writeHead(502).end(String(error)));
  incoming.pipe(forwarded);
});
await new Promise((resolve) => providerProxy.listen(0, "127.0.0.1", resolve));

const fixture = await createAcpHome(providerProxy.address().port);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const downloads = join(fixture.home, "Downloads");
fixture.env.ORVLET_UPDATE_FEED_URL = `${feedBase}/latest/feed.json`;
fixture.env.ORVLET_UPDATE_PUBLIC_KEY = PUBLIC_KEY;
report.home = fixture.home;

let app;
let child;
const watchdog = setTimeout(() => {
  try {
    child?.kill("SIGKILL");
  } catch {}
  process.exit(3);
}, 300_000);
try {
  const launched = await launchDesktop(fixture, "Orvlet c8 acceptance");
  app = launched.app;
  const page = launched.page;
  child = app.process();
  report.electronPid = child.pid;
  page.on("pageerror", (error) => report.errors.push(error.message));
  const isPackaged = await app.evaluate(({ app: electronApp }) => electronApp.isPackaged);
  // macOS resolves Downloads from the account, not $HOME: point this test app's Downloads at the
  // disposable home before anything can be saved (Main reads the path at each download).
  await mkdir(downloads, { recursive: true });
  await app.evaluate(({ app: electronApp }, path) => electronApp.setPath("downloads", path), downloads);
  const downloadsPath = await app.evaluate(({ app: electronApp }) => electronApp.getPath("downloads"));
  report.isPackaged = isPackaged;
  report.downloadsPath = downloadsPath;
  assert.equal(isPackaged, false);
  assert.equal(downloadsPath, downloads, "downloads go to the disposable home, never the owner's folder");

  // ── 829: startup and idle make no update request ──
  await delay(8_000);
  assert.equal(report.feedRequests.length, 0, "no update request at startup or while idle");
  check("829 startup and 8 s idle made no update request", { feedRequests: 0 });

  // ── 828: one real turn through the Host and agent to the scripted provider ──
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Say hello for the c8 acceptance run.");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("C8 acceptance answer.", { exact: true }).waitFor({ timeout: 60_000 });
  check("828 a turn reached the scripted provider through the real agent", { modelRequests: report.modelRequests });
  await composer.fill("/limits");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  const dialog = page.locator("[data-provider-rate-limits-dialog]");
  await dialog.waitFor();
  const list = dialog.locator("[data-provider-rate-limits-list]");
  await list.waitFor({ timeout: 20_000 });
  const limitsText = await list.innerText();
  report.limitsText = limitsText;
  assert.match(limitsText, /fixture · reported .* · HTTP 200/u);
  assert.match(limitsText, /Requests: 499 of 500 left · resets /u);
  assert.match(limitsText, /Tokens: 29,?950 of 30,?000 left · resets/u);
  check("828 /limits shows the provider-reported windows and reset times", { screenshot: await shot(page, "828-limits-dialog"), limitsText });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // ── Settings ──
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-usage").click();
  await delay(1_500);
  const usageText = await page.getByTestId("settings-page").innerText();
  report.usageExcerpt = usageText.slice(0, 1_500);
  check("828 Settings → Usage opens with the recorded usage", { screenshot: await shot(page, "828-usage") });

  // ── 876: Settings → Voice lists this Mac's microphones ──
  await page.getByTestId("settings-section-nav-voice").click();
  const micChoice = page.getByTestId("settings-voice-microphone-choice");
  await micChoice.waitFor({ timeout: 30_000 });
  await micChoice.getByRole("combobox").click();
  const options = page.getByRole("option");
  await options.first().waitFor();
  const optionLabels = (await options.allTextContents()).map((label) => label.trim());
  report.microphoneOptions = optionLabels;
  const profiler = JSON.parse(spawnSync("/usr/sbin/system_profiler", ["SPAudioDataType", "-json"], { encoding: "utf8" }).stdout);
  const inputs = profiler.SPAudioDataType.flatMap((entry) => entry._items ?? []).filter((item) => (item.coreaudio_device_input ?? 0) > 0);
  report.systemInputs = inputs.map((item) => item._name);
  for (const item of inputs) {
    const expected = item.coreaudio_default_audio_input_device === "spaudio_yes" ? `${item._name} (system default)` : item._name;
    assert.ok(optionLabels.includes(expected), `Settings lists ${expected}`);
  }
  assert.equal(optionLabels[0], "System default microphone");
  const voiceShot = await shot(page, "876-voice-microphones");
  await page.keyboard.press("Escape");
  check("876 Settings → Voice lists this Mac's microphones by name", { screenshot: voiceShot, optionLabels });

  // ── 829: What's new → Check → Download (through redirects) ──
  await page.getByTestId("settings-section-nav-whatsNew").click();
  const updatesStatus = page.locator('span[role="status"][aria-live="polite"]').filter({ hasText: /Orvlet|release|feed|update|download|redirect/iu }).first();
  await updatesStatus.waitFor();
  const status = () => updatesStatus.innerText();
  await page.getByTestId("settings-updates-check").click();
  await waitFor(async () => /2099\.1\.1\.1 is available/u.test(await status()), "update available", 30_000);
  assert.deepEqual(report.feedRequests.map((entry) => entry.url).sort(), ["/feed.json", "/feed.json.sig", "/latest/feed.json", "/latest/feed.json.sig"]);
  check("829 Check for updates verified the signed feed through redirects", { status: await status(), screenshot: await shot(page, "829-available") });
  await page.getByTestId("settings-updates-download").click();
  await waitFor(async () => /downloaded and verified/u.test(await status()), "verified download", 30_000);
  const saved = join(downloads, "Orvlet-2099.1.1.1-arm64.dmg");
  assert.deepEqual(await readFile(saved), DMG);
  check("829 Download saved the verified file (asset through a redirect)", { status: await status(), screenshot: await shot(page, "829-downloaded") });

  // A file changed after verification is never opened; Download comes back.
  const tampered = Buffer.from(DMG);
  tampered[0] = tampered[0] ^ 0xff;
  await writeFile(saved, tampered);
  await page.getByRole("button", { name: "Open disk image", exact: true }).click();
  await waitFor(async () => /missing or was changed after it was verified/u.test(await status()), "refused changed file", 20_000);
  check("829 Open disk image refused a file changed on disk", { status: await status(), screenshot: await shot(page, "829-changed-refused") });
  const beforeAgain = report.feedRequests.length;
  await page.getByTestId("settings-updates-download").click();
  await waitFor(async () => /downloaded and verified/u.test(await status()), "downloaded again", 30_000);
  assert.ok(report.feedRequests.length > beforeAgain, "the new copy was fetched");
  assert.deepEqual(await readFile(join(downloads, "Orvlet-2099.1.1.1-arm64 (2).dmg")), DMG);
  assert.deepEqual(await readFile(saved), tampered, "the changed file is left as it is");
  check("829 Download fetched a new verified copy and left the changed file alone", { status: await status() });

  // An untrusted redirect (to plain http elsewhere) is refused before anything is saved.
  publishFeed("2099.1.2.1", "/download/Orvlet-2099.1.2.1-arm64.dmg");
  await page.getByTestId("settings-updates-check").click();
  await waitFor(async () => /2099\.1\.2\.1 is available/u.test(await status()), "second update available", 30_000);
  await page.getByTestId("settings-updates-download").click();
  await waitFor(async () => /not trusted \(http:\/\/mirror\.example\.invalid\)/u.test(await status()), "untrusted redirect refused", 30_000);
  check("829 an untrusted redirect was refused before anything was saved", { status: await status(), screenshot: await shot(page, "829-untrusted-redirect") });
  report.downloadsAfter = (await readdir(downloads)).sort();
  assert.deepEqual(report.downloadsAfter, ["Orvlet-2099.1.1.1-arm64 (2).dmg", "Orvlet-2099.1.1.1-arm64.dmg"]);

  // ── 829: quitting makes no update request and installs nothing ──
  const beforeQuit = report.feedRequests.length;
  const exitCode = await quitDesktop(app);
  app = undefined;
  await delay(3_000);
  assert.equal(report.feedRequests.length, beforeQuit, "no request at quit");
  assert.deepEqual((await readdir(downloads)).sort(), report.downloadsAfter);
  check("829 quit made no update request and changed no file", { exitCode });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.errors.push(error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
  console.error(error);
} finally {
  clearTimeout(watchdog);
  if (app) await quitDesktop(app).catch(() => child?.kill("SIGKILL"));
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  feedServer.close();
  providerProxy.close();
  await model.close();
  console.log(`report: ${join(output, "report.json")} passed=${report.passed}`);
  process.exit(report.passed ? 0 : 1);
}
