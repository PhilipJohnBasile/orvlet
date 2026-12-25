// Run with: ORVLET_TEST_SSHD=1 pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/site-command.row1508.test.ts
// `orvlet site` (specs/user-owned-sites.md): the BUILT CLI in an isolated HOME publishes a dashboard
// with CSV, SQLite and JSON data to a folder destination and, over the system sftp client, to an
// unprivileged loopback sshd; headless Chromium opens the published pages through a loopback static
// server (every other host is blocked).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { chromium, type Browser } from "playwright-core";
import { sshdAvailable, startTestSshd } from "../../../../../tests/support/unprivilegedSshd.ts";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli } from "./headless-harness.ts";

const FX = join(REPO_ROOT, "tests/fixtures/rescope/site");
const sshdEnabled = process.env.ORVLET_TEST_SSHD === "1" && sshdAvailable;

/** A Chromium already on this Mac: a cached Playwright headless shell, else Google Chrome (fresh profile). */
async function chromiumExecutable(): Promise<string | undefined> {
  const cache = join(homedir(), "Library", "Caches", "ms-playwright");
  const shells = (await readdir(cache).catch(() => [] as string[])).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse();
  for (const dir of shells) {
    const candidate = join(cache, dir, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");
    if (existsSync(candidate)) return candidate;
  }
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return existsSync(chrome) ? chrome : undefined;
}

async function staticServer(root: string): Promise<{ port: number; server: Server }> {
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      let path = normalize(join(root, decodeURIComponent(url.pathname)));
      if (path !== root && !path.startsWith(root + sep)) return response.writeHead(403).end();
      if (url.pathname.endsWith("/")) path = join(path, "index.html");
      try {
        const body = await readFile(path);
        response.writeHead(200, { "content-type": path.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream" }).end(body);
      } catch {
        response.writeHead(404).end("not found");
      }
    })();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as { port: number }).port, server };
}

async function makeDb(path: string, deals: [string, string, number][]): Promise<void> {
  await rm(path, { force: true });
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE deals (id INTEGER PRIMARY KEY, region TEXT, stage TEXT, amount INTEGER, contact_password TEXT)");
  const insert = db.prepare("INSERT INTO deals (region, stage, amount, contact_password) VALUES (?, ?, ?, 'hunter2-do-not-publish')");
  for (const d of deals) insert.run(...d);
  db.close();
}

test("site: build, preview, link and passphrase sites, per-viewer sections, update and revoke", { skip: !existsSync(CLI_BUNDLE) }, async (t) => {
  const home = await createIsolatedHome();
  const work = await mkdtemp(join(tmpdir(), "orvlet-site-row1508-"));
  const site = join(work, "dashboard");
  await cp(FX, site, { recursive: true });
  await makeDb(join(site, "data", "crm.sqlite"), [["Northwind", "won", 5000], ["Northwind", "open", 1500], ["Southgate", "won", 2500]]);
  const cli = async (...args: string[]) => {
    const r = await runCli(["site", ...args], { env: home.env, cwd: home.workspace, timeoutMs: 180_000 });
    return { ...r, json: () => JSON.parse(r.stdout) };
  };
  let browser: Browser | undefined;
  const servers: Server[] = [];
  try {
    const executablePath = await chromiumExecutable();
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    const context = await browser.newContext();
    const blocked: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === "127.0.0.1") return route.continue();
      blocked.push(url.href);
      return route.abort();
    });
    const page = await context.newPage();
    const open = async (url: string, passphrase?: string) => {
      await page.goto(url);
      if (passphrase !== undefined) {
        await page.fill("#orvlet-site-passphrase", passphrase);
        await page.click("button[type=submit]");
        await page.waitForFunction(() => document.body?.dataset.ready === "1" || /does not open/u.test(document.getElementById("orvlet-site-error")?.textContent ?? ""), null, { timeout: 60_000 });
      } else await page.waitForFunction(() => document.body?.dataset.ready === "1");
      return await page.evaluate(() => ({
        ready: document.body.dataset.ready === "1",
        error: document.getElementById("orvlet-site-error")?.textContent ?? null,
        sections: Object.fromEntries([...document.querySelectorAll("section")].map((s) => [s.id.slice(4), { rows: (s as HTMLElement).dataset.rows, text: s.querySelector("pre")?.textContent ?? "" }])),
        absent: [...document.querySelectorAll("[id^=absent-]")].map((e) => e.id.slice(7)),
      }));
    };

    // Build report: inlined assets, the external reference, rendered sections, nothing found.
    const built = (await cli("build", site, "--json")).json();
    assert.deepEqual(built.assets.map((a: { ref: string }) => a.ref).sort(), ["app.js", "logo.svg", "style.css"]);
    assert.deepEqual(built.external, ["https://fonts.googleapis.com/css2?family=Inter&display=swap"]);
    assert.deepEqual(built.sections.map((s: { id: string; rows: number | null }) => [s.id, s.rows]), [["orders", 3], ["pipeline", 3], ["notes", null]]);
    assert.equal(built.findings.page + Object.values(built.findings.sections as Record<string, number>).reduce((a, b) => a + b, 0), 0);
    const preview = (await cli("preview", site, "--json")).json();
    assert.ok(preview.preview.startsWith(join(home.home, ".orvlet", "sites", "v1", "previews")));
    assert.match(await readFile(preview.preview, "utf8"), /window\.ORVLET_SITE_DATA=.*Northwind/u);

    // Folder destination, link access; the secret scan blocks until --redact.
    const pages = join(work, "pages");
    await mkdir(pages);
    const pagesHttp = await staticServer(pages);
    servers.push(pagesHttp.server);
    assert.equal((await cli("destination", "add-folder", "pages", pages, "--base-url", `http://127.0.0.1:${pagesHttp.port}`)).code, 0);
    const linkSite = (await cli("create", site, "--destination", "pages", "--access", "link", "--slug", "dash-link", "--json")).json();
    assert.match(linkSite.linkId, /^[a-z2-7]{26}$/u);
    await writeFile(join(site, "data", "notes.json"), JSON.stringify({ headline: "Q3 closed above plan", debug: "api_key=sk-live-abcdefghijklmnopqrstuvwxyz" }));
    const refused = await cli("publish", "dash-link");
    assert.equal(refused.code, 3);
    assert.match(refused.stderr, /--redact/u);
    assert.equal((await readdir(pages)).length, 0, "nothing was written");
    const redacted = await cli("publish", "dash-link", "--redact", "--json");
    assert.equal(redacted.code, 0, redacted.stderr);
    const linkFile = join(pages, linkSite.siteDir, "index.html");
    const linkHtml = await readFile(linkFile, "utf8");
    assert.ok(!linkHtml.includes("sk-live-abcdefghijklmnopqrstuvwxyz") && linkHtml.includes("[REDACTED]"));
    const linkView = await open(linkSite.link);
    assert.deepEqual(Object.keys(linkView.sections), ["orders", "pipeline", "notes"]);
    assert.equal(linkView.sections.orders!.rows, "3");
    assert.ok(blocked.some((u) => u.startsWith("https://fonts.googleapis.com/")), "the external reference was requested by the browser (and blocked here)");
    await writeFile(join(site, "data", "notes.json"), JSON.stringify({ headline: "Q3 closed above plan", owner: "Sales ops" }));
    // A file changed after publishing is kept by revoke.
    await appendFile(linkFile, "<!-- edited -->");
    const linkRevoke = (await cli("revoke", "dash-link", "--json")).json();
    assert.deepEqual(linkRevoke.kept, ["index.html"]);
    assert.ok(existsSync(linkFile));

    if (!sshdEnabled) {
      t.diagnostic("SFTP part skipped: set ORVLET_TEST_SSHD=1 (needs /usr/sbin/sshd and /usr/libexec/sftp-server).");
      return;
    }
    const sshd = await startTestSshd();
    try {
      const www = join(sshd.home, "www");
      const wwwHttp = await staticServer(www);
      servers.push(wwwHttp.server);
      const knownHosts = join(sshd.dir, "client_known_hosts");
      await writeFile(knownHosts, `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
      const emptyKnown = join(sshd.dir, "empty_known_hosts");
      await writeFile(emptyKnown, "");
      const sshConfig = join(sshd.dir, "client_config");
      await writeFile(sshConfig, "");
      const sftp = ["--host", "127.0.0.1", "--port", String(sshd.port), "--user", userInfo().username, "--path", www, "--identity-file", sshd.clientKey, "--ssh-config", sshConfig];
      assert.equal((await cli("destination", "add-sftp", "unknown-host", ...sftp, "--known-hosts", emptyKnown)).code, 0);
      assert.equal((await cli("destination", "add-sftp", "own", ...sftp, "--known-hosts", knownHosts, "--base-url", `http://127.0.0.1:${wwwHttp.port}`)).code, 0);

      assert.equal((await cli("create", site, "--destination", "unknown-host", "--access", "link", "--slug", "nohost")).code, 0);
      const noHost = await cli("publish", "nohost");
      assert.equal(noHost.code, 3, noHost.stderr);
      assert.match(noHost.stderr, /never accepts a host key/u);

      const dash = (await cli("create", site, "--destination", "own", "--access", "passphrase", "--slug", "dash", "--json")).json();
      assert.equal((await cli("publish", "dash")).code, 3, "no viewer yet");
      const ann = (await cli("viewer", "add", "dash", "--label", "Ann (finance)", "--json")).json();
      const ben = (await cli("viewer", "add", "dash", "--label", "Ben (field sales)", "--sections", "orders", "--json")).json();
      assert.match(ann.passphrase, /^([A-Z2-7]{4}-){5}[A-Z2-7]{4}$/u);
      const published = await cli("publish", "dash", "--json");
      assert.equal(published.code, 0, published.stderr);
      const remoteFile = join(www, dash.siteDir, "index.html");
      const bytes = await readFile(remoteFile, "utf8");
      for (const leak of ["Northwind", "Southgate", "crm.sqlite", "SUM(amount)", "hunter2", site, ann.passphrase, "Q3 closed"]) {
        assert.ok(!bytes.includes(leak), `the published file does not contain ${leak}`);
      }
      const keys = await readFile(join(home.home, ".orvlet", "sites", "v1", "viewer-keys.json"), "utf8");
      assert.match(keys, /enc:kc:v1:/u);
      assert.ok(!keys.includes(ann.passphrase) && !(await readFile(join(home.home, ".orvlet", "sites", "v1", "sites.json"), "utf8")).includes(ann.passphrase), "passphrases are not stored");

      const annView = await open(dash.link, ann.passphrase);
      assert.ok(annView.ready);
      assert.deepEqual(Object.keys(annView.sections), ["orders", "pipeline", "notes"]);
      assert.match(annView.sections.pipeline!.text, /"amount":5000/u);
      const benView = await open(dash.link, ben.passphrase.toLowerCase().replace(/-/gu, " "));
      assert.deepEqual(Object.keys(benView.sections), ["orders"]);
      assert.deepEqual(benView.absent, ["pipeline", "notes"]);
      const wrong = await open(dash.link, "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF");
      assert.equal(wrong.ready, false);
      assert.equal(wrong.error, "That passphrase does not open this site.");

      // Update in place: new data from the user's own source.
      await appendFile(join(site, "data", "orders.csv"), "1004,Southgate,990\n");
      assert.equal((await cli("publish", "dash")).code, 0);
      assert.equal((await open(dash.link, ann.passphrase)).sections.orders!.rows, "4");

      // Revoking Ben re-encrypts with new keys: Ben's passphrase fails, Ann's still works.
      const revokedBen = (await cli("viewer", "revoke", "dash", ben.id, "--json")).json();
      assert.equal(revokedBen.republished, true);
      assert.equal((await open(dash.link, ben.passphrase)).error, "That passphrase does not open this site.");
      assert.equal((await open(dash.link, ann.passphrase)).sections.orders!.rows, "4");
      assert.notEqual(await readFile(remoteFile, "utf8"), bytes);
      const keysAfter = JSON.parse(await readFile(join(home.home, ".orvlet", "sites", "v1", "viewer-keys.json"), "utf8"));
      assert.deepEqual(Object.keys(keysAfter.dash), [ann.id], "the revoked viewer's key is forgotten");

      // Revoking the site deletes it.
      assert.equal((await cli("revoke", "dash")).code, 0);
      assert.equal((await fetch(dash.link)).status, 404);
      assert.equal(existsSync(join(www, dash.siteDir)), false);
      const shown = (await cli("show", "dash", "--json")).json();
      assert.ok(shown.revokedAt);
      assert.equal(shown.publications.length, 3);
    } finally {
      await sshd.stop();
    }
  } finally {
    await browser?.close();
    for (const s of servers) {
      s.closeAllConnections();
      await new Promise<void>((done) => s.close(() => done()));
    }
    await home.cleanup();
    await rm(work, { recursive: true, force: true });
  }
});
