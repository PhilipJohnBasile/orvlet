// Built-in browser site permissions and download history (specs/browser-use.md, "Site permissions
// and downloads"). Downloads use fake items; files exist only in a scratch folder. Run:
//   pnpm exec tsx --test tests/browser-site-permissions.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_BROWSER_DOWNLOAD_ENTRIES, MAX_BROWSER_PERMISSION_SITES, updateBrowserSitePermission } from "../packages/shared/src/browserSitePermissions.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { decideDesktopPermission, decideEmbeddedBrowserPermission } from "../packages/desktop/src/main/desktopRendererSecurityPolicy.ts";
import { createBrowserDownloadHistory, type DownloadItemLike } from "../packages/desktop/src/main/browserView/browserDownloadHistory.ts";

test("site permissions: defaults, allow and block per origin, frame origin, agent profiles", () => {
  const sites = {
    "https://meet.example.com": { media: "allow" as const, fullscreen: "block" as const, "clipboard-read": "allow" as const },
    "http://localhost:3000": { geolocation: "allow" as const },
  };
  const decide = (permission: string, url: string | undefined, withSites = true) =>
    decideEmbeddedBrowserPermission({ permission, requestingUrl: url, ...(withSites ? { sitePermissions: sites } : {}) });

  // Defaults (no setting): clipboard write and fullscreen only.
  assert.equal(decide("clipboard-sanitized-write", "https://other.example"), true);
  assert.equal(decide("fullscreen", "https://other.example"), true);
  assert.equal(decide("media", "https://other.example"), false);
  assert.equal(decide("clipboard-read", "https://other.example"), false);
  assert.equal(decide("notifications", "https://meet.example.com"), false, "not a site permission");
  // Allow and block win for that origin only.
  assert.equal(decide("media", "https://meet.example.com/room/1"), true);
  assert.equal(decide("clipboard-read", "https://meet.example.com"), true);
  assert.equal(decide("fullscreen", "https://meet.example.com"), false);
  assert.equal(decide("media", "https://MEET.example.com"), true, "hosts are case-insensitive");
  assert.equal(decide("media", "https://meet.example.com:8443"), false, "another port is another site");
  assert.equal(decide("media", "http://meet.example.com"), false, "another scheme is another site");
  assert.equal(decide("media", "https://evil.meet.example.com"), false, "subdomains do not inherit");
  assert.equal(decide("geolocation", "http://localhost:3000/map"), true);
  assert.equal(decide("media", "data:text/html,x"), false);
  assert.equal(decide("media", undefined), false);
  // Agent task profiles pass no site table: always the defaults.
  assert.equal(decide("media", "https://meet.example.com", false), false);
  assert.equal(decide("fullscreen", "https://meet.example.com", false), true);
  // The app surface is unaffected by site settings.
  assert.equal(
    decideDesktopPermission({ surface: "app", permission: "media", requestingUrl: "https://meet.example.com", isAppUrl: () => false, sitePermissions: sites }),
    false,
  );
  assert.equal(
    decideDesktopPermission({ surface: "embedded-browser", permission: "media", requestingUrl: "https://meet.example.com", isAppUrl: () => false, sitePermissions: sites }),
    true,
  );

  // Updating settings.
  let next = updateBrowserSitePermission(sites, "https://meet.example.com", "media", null);
  assert.deepEqual(next["https://meet.example.com"], { fullscreen: "block", "clipboard-read": "allow" });
  next = updateBrowserSitePermission(next, "http://localhost:3000", "geolocation", null);
  assert.equal(next["http://localhost:3000"], undefined, "a site without settings is dropped");
  assert.deepEqual(sites["https://meet.example.com"].media, "allow", "the input is not changed");

  // Validation.
  assert.deepEqual(appSettingsSchema.parse({}).browserSitePermissions, {});
  assert.ok(appSettingsPatchSchema.safeParse({ browserSitePermissions: sites }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ browserSitePermissions: { "https://x.test": { notifications: "allow" } } }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ browserSitePermissions: { "https://x.test": { media: "maybe" } } }).success);
  assert.ok(!appSettingsPatchSchema.safeParse({ browserSitePermissions: { "file:///etc": { media: "allow" } } }).success);
  const many = Object.fromEntries(Array.from({ length: MAX_BROWSER_PERMISSION_SITES + 1 }, (_, index) => [`https://s${index}.test`, { media: "block" }]));
  assert.ok(!appSettingsPatchSchema.safeParse({ browserSitePermissions: many }).success);
});

class FakeItem extends EventEmitter implements DownloadItemLike {
  savePath = "";
  received = 0;
  constructor(
    private readonly url: string,
    private readonly name: string,
    private readonly total: number,
  ) {
    super();
  }
  getURL() {
    return this.url;
  }
  getFilename() {
    return this.name;
  }
  getSavePath() {
    return this.savePath;
  }
  getMimeType() {
    return "application/pdf";
  }
  getTotalBytes() {
    return this.total;
  }
  getReceivedBytes() {
    return this.received;
  }
}

test("download history: states, progress, redaction, agent tabs, persistence, remove, clear, reveal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-downloads-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "state", "browser-downloads.json");
  let clock = 1_000;
  let changes = 0;
  const history = await createBrowserDownloadHistory({ filePath, now: () => clock, onChanged: () => (changes += 1) });
  const shared = new EventEmitter();
  const agent = new EventEmitter();
  history.attach(shared as never, { agentProfile: false });
  history.attach(shared as never, { agentProfile: false }); // idempotent
  history.attach(agent as never, { agentProfile: true });

  const report = new FakeItem("https://user:secret@files.example.com/report.pdf#page=2", "report.pdf", 100);
  shared.emit("will-download", {}, report);
  assert.equal(history.list().length, 1, "one entry although attached twice");
  assert.equal(history.list()[0]!.url, "https://files.example.com/report.pdf", "credentials and fragment removed");
  assert.equal(history.list()[0]!.state, "progressing");
  report.savePath = join(dir, "report.pdf");
  report.received = 40;
  report.emit("updated", {}, "progressing");
  assert.equal(history.list()[0]!.receivedBytes, 40);
  assert.equal(history.list()[0]!.savePath, report.savePath);
  await writeFile(report.savePath, "pdf");
  report.received = 100;
  clock = 2_000;
  report.emit("done", {}, "completed");
  const done = history.list()[0]!;
  assert.deepEqual([done.state, done.receivedBytes, done.endedAt, done.fromAgentTab], ["completed", 100, 2_000, false]);
  assert.equal(await history.revealablePath(done.id), report.savePath);

  const fromAgent = new FakeItem("https://files.example.com/data.csv", "data.csv", 10);
  agent.emit("will-download", {}, fromAgent);
  fromAgent.emit("done", {}, "cancelled");
  assert.deepEqual([history.list()[0]!.fileName, history.list()[0]!.state, history.list()[0]!.fromAgentTab], ["data.csv", "cancelled", true]);
  assert.equal(await history.revealablePath(history.list()[0]!.id), null, "only completed downloads are revealed");

  const signed = new FakeItem("https://bucket.s3.amazonaws.com/f.zip?X-Amz-Signature=abc123&X-Amz-Credential=AKIA1&token=t0k&v=2", "f.zip", 1);
  shared.emit("will-download", {}, signed);
  assert.equal(
    history.list()[0]!.url,
    "https://bucket.s3.amazonaws.com/f.zip?X-Amz-Signature=[redacted]&X-Amz-Credential=[redacted]&token=[redacted]&v=2",
    "signed-URL parts are redacted",
  );
  signed.emit("done", {}, "cancelled");
  const more = new FakeItem("https://dl.example.com/a?jwt=j1&auth_token=a1&access-token=a2&rlkey=r1&X-Session-Token=s1&Client_Secret=c1&dl=1", "a", 1);
  shared.emit("will-download", {}, more);
  assert.equal(
    history.list()[0]!.url,
    "https://dl.example.com/a?jwt=[redacted]&auth_token=[redacted]&access-token=[redacted]&rlkey=[redacted]&X-Session-Token=[redacted]&Client_Secret=[redacted]&dl=1",
    "named and generic token/secret parameters are redacted",
  );
  more.emit("done", {}, "cancelled");
  // Progress is debounced: many updates, one write and one broadcast later.
  const beforeProgress = changes;
  const progress = new FakeItem("https://files.example.com/p.bin", "p.bin", 20);
  shared.emit("will-download", {}, progress);
  const afterStart = changes;
  for (let tick = 0; tick < 20; tick += 1) {
    progress.received = tick;
    progress.emit("updated", {}, "progressing");
  }
  assert.equal(changes, afterStart, "no broadcast per progress event");
  assert.ok(afterStart > beforeProgress, "a start is broadcast at once");
  progress.emit("done", {}, "completed");

  // A still-running download becomes interrupted after a restart; entries survive.
  const running = new FakeItem("https://files.example.com/big.iso", "big.iso", 1e9);
  shared.emit("will-download", {}, running);
  await history.flush();
  assert.ok(changes >= 4);
  const reloaded = await createBrowserDownloadHistory({ filePath });
  assert.deepEqual(reloaded.list().map((entry) => [entry.fileName, entry.state]), [["big.iso", "interrupted"], ["p.bin", "completed"], ["a", "cancelled"], ["f.zip", "cancelled"], ["data.csv", "cancelled"], ["report.pdf", "completed"]]);
  assert.doesNotMatch(await readFile(filePath, "utf8"), /secret/u, "no credentials on disk");

  // Entries written by an older build are redacted again when loaded, and the file is cleaned.
  const legacyPath = join(dir, "legacy.json");
  await writeFile(legacyPath, JSON.stringify({ version: 1, entries: [{ id: "old", url: "https://dl.example.com/x?rlkey=abc&jwt=eyJ.x.y&v=1", fileName: "x", savePath: null, mimeType: "", totalBytes: 1, receivedBytes: 1, state: "completed", startedAt: 1, endedAt: 2, fromAgentTab: false }] }));
  const legacy = await createBrowserDownloadHistory({ filePath: legacyPath });
  assert.equal(legacy.list()[0]!.url, "https://dl.example.com/x?rlkey=[redacted]&jwt=[redacted]&v=1");
  await legacy.flush();
  assert.doesNotMatch(await readFile(legacyPath, "utf8"), /abc|eyJ/u, "the cleaned history is written back");

  // More parameters, path forms and data: URLs.
  const redact = (await import("../packages/shared/src/browserSitePermissions.ts")).redactDownloadUrl;
  assert.equal(
    redact("https://h.example/f?pwd=1&pass=2&api-key=3&x-api-key=4&access_key=5&sid=6&PHPSESSID=7&hmac=8&ticket=9&otp=10&page=2"),
    "https://h.example/f?pwd=[redacted]&pass=[redacted]&api-key=[redacted]&x-api-key=[redacted]&access_key=[redacted]&sid=[redacted]&PHPSESSID=[redacted]&hmac=[redacted]&ticket=[redacted]&otp=[redacted]&page=2",
  );
  const pathForms = redact("https://h.example/dl;jsessionid=ABC123/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig-part/file.zip");
  assert.doesNotMatch(pathForms, /ABC123|eyJhbG|sig-part/u);
  assert.match(pathForms, /file\.zip$/u);
  assert.equal(redact("data:text/plain;base64,aHVudGVyMg=="), "data:[redacted]");
  // The review's download probes: ordinary file names stay, tokens go, and redaction is idempotent.
  const DOWNLOAD_PROBES: Array<[string, string]> = [
    ["https://github.com/nodejs/node/releases/download/v24.14.0/node-v24.14.0-darwin-arm64.tar.gz", "https://github.com/nodejs/node/releases/download/v24.14.0/node-v24.14.0-darwin-arm64.tar.gz"],
    [
      "https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345678/9a8b7c6d-1234-5678-9abc-def012345678?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20260930&X-Amz-Signature=abc123&response-content-disposition=attachment%3B%20filename%3Dapp.dmg",
      "https://objects.githubusercontent.com/github-production-release-asset-2e65be/12345678/9a8b7c6d-1234-5678-9abc-def012345678?X-Amz-Algorithm=[redacted]&X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&response-content-disposition=attachment%3B%20filename%3Dapp.dmg",
    ],
    ["https://cdn.example.com/files/3f2a9c1b7e4d8a6f0b5c2e9d1a7f4b8c/report.pdf", "https://cdn.example.com/files/[redacted]/report.pdf"],
    ["https://drive.usercontent.google.com/download?id=1A2b3C4d5E6f7G8h9I0jKlMnOpQrStUvW&export=download", "https://drive.usercontent.google.com/download?id=[redacted]&export=download"],
    ["https://example.com/Invoice_2026-09-30_INV000123456.pdf", "https://example.com/Invoice_2026-09-30_INV000123456.pdf"],
    ["https://example.com/download/Q3Report2026v2Final.xlsx", "https://example.com/download/Q3Report2026v2Final.xlsx"],
    ["https://example.com/dl?file=Report2026Q3Final9.pdf", "https://example.com/dl?file=Report2026Q3Final9.pdf"],
    [
      "https://files.pythonhosted.org/packages/ab/cd/ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789/numpy-2.1.0-cp312-cp312-macosx_14_0_arm64.whl",
      "https://files.pythonhosted.org/packages/ab/cd/[redacted]/numpy-2.1.0-cp312-cp312-macosx_14_0_arm64.whl",
    ],
    ["https://example.com/a%20b/c?x=1&y=a%20b#frag", "https://example.com/a%20b/c?x=1&y=a%20b"],
    ["blob:https://example.com/9a8b7c6d-1234-5678-9abc-def012345678", "blob:https://example.com/9a8b7c6d-1234-5678-9abc-def012345678"],
    ["file:///Users/example/Downloads/a.pdf", "file:///Users/example/Downloads/a.pdf"],
    ["https://user:pw@example.com/a.zip", "https://example.com/a.zip"],
    ["https://example.com/a.zip?card=4111+1111+1111+1111", "https://example.com/a.zip?card=[redacted]"],
    ["https://example.com:8443/a.zip", "https://example.com:8443/a.zip"],
    ["https://[::1]:8080/a.zip", "https://[::1]:8080/a.zip"],
    ["https://example.com/", "https://example.com/"],
    ["https://example.com", "https://example.com/"],
    ["https://example.com/path;jsessionid=ABC;x=1/a.zip", "https://example.com/path;jsessionid=[redacted];x=1/a.zip"],
  ];
  for (const [input, expected] of DOWNLOAD_PROBES) {
    assert.equal(redact(input), expected, input);
    assert.equal(redact(expected), expected, `${input}: redaction is idempotent`);
  }
  // A blob: URL keeps its origin; user name, password and fragment go; its path gets the token checks.
  assert.equal(redact("blob:https://user:pw@example.com/9a8b7c6d-1234-5678-9abc-def012345678#frag"), "blob:https://example.com/9a8b7c6d-1234-5678-9abc-def012345678");
  assert.equal(redact("blob:https://example.com/aZ3kP9qL2mX7vB4nW8"), "blob:https://example.com/[redacted]");
  // blob: forms: an opaque origin and file: keep their form (idempotent); nested blob: is refused.
  for (const [input, expected] of [
    ["blob:null/9a8b7c6d-1234-5678-9abc-def012345678", "blob:null/9a8b7c6d-1234-5678-9abc-def012345678"],
    ["blob:file:///Users/example/a.pdf", "blob:file:///Users/example/a.pdf"],
    ["blob:blob:https://example.com/9a8b7c6d-1234-5678-9abc-def012345678", ""],
    ["blob:not a url", ""],
  ]) {
    assert.equal(redact(input!), expected, input);
    assert.equal(redact(expected!), expected, `${input}: idempotent`);
  }
  // `+` is a space in query values before the card and token checks.
  assert.equal(redact("https://h.example/f?note=4111+1111+1111+1111&x=1"), "https://h.example/f?note=[redacted]&x=1");

  // `;`-separated parameters and keys hidden with NUL or percent-encoding.
  assert.equal(redact("https://h.example/f?a=1;token=abc;b=2"), "https://h.example/f?a=1;token=[redacted];b=2");
  assert.equal(redact("https://h.example/f?to%00ken=abc&x=1"), "https://h.example/f?to%00ken=[redacted]&x=1");
  assert.equal(redact("https://h.example/f?%74oken=abc"), "https://h.example/f?%74oken=[redacted]");

  // A history file that cannot be read is moved aside, not overwritten; entries without a string URL
  // are dropped once and the file is not rewritten again on the next start.
  const brokenPath = join(dir, "broken.json");
  await writeFile(brokenPath, "{ not json");
  const fresh = await createBrowserDownloadHistory({ filePath: brokenPath, logger: { warn: () => undefined } });
  assert.deepEqual(fresh.list(), []);
  const asides = (await readdir(dir)).filter((name) => name.startsWith("broken.json.unreadable-"));
  assert.equal(asides.length, 1);
  assert.equal(await readFile(join(dir, asides[0]!), "utf8"), "{ not json");
  // A second unreadable file gets its own name; nothing earlier is replaced.
  await writeFile(brokenPath, "{ still not json");
  await createBrowserDownloadHistory({ filePath: brokenPath, logger: { warn: () => undefined } });
  assert.equal((await readdir(dir)).filter((name) => name.startsWith("broken.json.unreadable-")).length, 2);
  // When the file cannot be moved, it is never overwritten: the history lives in memory only.
  const lockedDir = join(dir, "locked");
  await mkdir(lockedDir);
  const lockedPath = join(lockedDir, "h.json");
  await writeFile(lockedPath, "{ broken");
  await chmod(lockedDir, 0o500);
  try {
    const memory = await createBrowserDownloadHistory({ filePath: lockedPath, logger: { warn: () => undefined } });
    const lockedSession = new EventEmitter();
    memory.attach(lockedSession as never, { agentProfile: false });
    lockedSession.emit("will-download", {}, new FakeItem("https://f.example/m", "m", 1));
    await memory.flush();
    assert.equal(memory.list().length, 1);
    assert.equal(await readFile(lockedPath, "utf8"), "{ broken", "the unreadable file is untouched");
  } finally {
    await chmod(lockedDir, 0o700);
  }
  const mixedPath = join(dir, "mixed.json");
  await writeFile(mixedPath, JSON.stringify({ version: 1, entries: [{ id: "a", url: null }, { id: "b", url: "https://f.example/b", fileName: "b", savePath: null, mimeType: "", totalBytes: 1, receivedBytes: 1, state: "completed", startedAt: 1, endedAt: 2, fromAgentTab: false }] }));
  let writes = 0;
  const mixed = await createBrowserDownloadHistory({ filePath: mixedPath, onChanged: () => (writes += 1) });
  await mixed.flush();
  assert.deepEqual(mixed.list().map((entry) => entry.id), ["b"]);
  assert.equal(writes, 1, "the dropped entry is written away once");
  let rewrites = 0;
  const again = await createBrowserDownloadHistory({ filePath: mixedPath, onChanged: () => (rewrites += 1) });
  await again.flush();
  assert.equal(rewrites, 0, "an unchanged history is not rewritten on start");

  // "From an agent tab" follows the owner of the web contents, not the profile.
  const owned = await createBrowserDownloadHistory({ filePath: join(dir, "owned.json"), isUserControlledWebContents: (id) => id === 7 });
  const sharedProfile = new EventEmitter();
  owned.attach(sharedProfile as never, { agentProfile: false });
  sharedProfile.emit("will-download", {}, new FakeItem("https://f.example/u", "u", 1), { id: 7 });
  sharedProfile.emit("will-download", {}, new FakeItem("https://f.example/g", "g", 1), { id: 8 });
  sharedProfile.emit("will-download", {}, new FakeItem("https://f.example/n", "n", 1));
  assert.deepEqual(owned.list().map((entry) => [entry.fileName, entry.fromAgentTab]), [["n", false], ["g", true], ["u", false]]);
  await owned.flush();

  // A missing file is not revealed; remove and clear never delete files.
  await rm(report.savePath);
  assert.equal(await reloaded.revealablePath(done.id), null);
  await writeFile(report.savePath, "pdf");
  await reloaded.remove(done.id);
  assert.equal(reloaded.list().length, 5);
  await reloaded.clear();
  assert.deepEqual(reloaded.list(), []);
  assert.equal(await readFile(report.savePath, "utf8"), "pdf", "the file stays");
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")).entries, []);

  // The cap keeps the newest entries.
  const capped = await createBrowserDownloadHistory({ filePath: join(dir, "cap.json") });
  const session = new EventEmitter();
  capped.attach(session as never, { agentProfile: false });
  for (let index = 0; index < MAX_BROWSER_DOWNLOAD_ENTRIES + 3; index += 1) {
    session.emit("will-download", {}, new FakeItem(`https://f.example/${index}`, `f${index}`, 1));
  }
  assert.equal(capped.list().length, MAX_BROWSER_DOWNLOAD_ENTRIES);
  assert.equal(capped.list()[0]!.fileName, `f${MAX_BROWSER_DOWNLOAD_ENTRIES + 2}`);
  await capped.flush();
});
