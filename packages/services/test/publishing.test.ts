// specs/publishing.md. Run: pnpm exec tsx --test packages/services/test/publishing.test.ts
// Gist publishing runs against a fake `gh` (records its arguments and the request body) and a fake
// GitHub API server on 127.0.0.1 (token path). Nothing leaves this Mac.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishSlug, scanPublishFiles, normalizePublishBaseUrl } from "@orvlet/shared/publishing";
import { createPublishingService } from "../src/publishing/publishingService.js";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-publishing-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A fake `gh`: logs argv and the --input body, answers gist create/delete like the API. */
async function fakeGh(dir: string, options: { deleteStatus?: "ok" | "404" | "auth" } = {}) {
  const log = join(dir, "gh-log.jsonl");
  const script = join(dir, "gh");
  await writeFile(
    script,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const inputIndex = args.indexOf("--input");
const body = inputIndex >= 0 ? fs.readFileSync(args[inputIndex + 1], "utf8") : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, body, host: process.env.GH_HOST, prompt: process.env.GH_PROMPT_DISABLED }) + "\\n");
if (args[0] === "--version") { console.log("gh version 2.0.0"); process.exit(0); }
if (args[0] === "api" && args[2] === "POST") { console.log(JSON.stringify({ id: "abc123", html_url: "https://gist.github.com/me/abc123" })); process.exit(0); }
if (args[0] === "api" && args[2] === "DELETE") {
  const mode = ${JSON.stringify(options.deleteStatus ?? "ok")};
  if (mode === "404") { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
  if (mode === "auth") { console.error("HTTP 401: Bad credentials"); process.exit(1); }
  process.exit(0);
}
process.exit(2);
`,
  );
  await chmod(script, 0o755);
  return {
    script,
    calls: async () =>
      (await readFile(log, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; body: string | null; host: string; prompt: string }),
  };
}

test("scan: limits, paths, binary files and redaction counts", () => {
  const scan = scanPublishFiles(
    [
      { path: "index.html", dataBase64: b64(`<p>key ${SECRET}</p>`) },
      { path: "img/logo.png", dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString("base64") },
    ],
    "folder",
  );
  assert.deepEqual(scan.problems, []);
  assert.equal(scan.redactions, 1);
  assert.equal(scan.files[0]!.text, "<p>key [REDACTED]</p>");
  assert.equal(scan.files[1]!.binary, true);
  const gist = scanPublishFiles(
    [
      { path: "img/logo.png", dataBase64: Buffer.from([0, 1, 2]).toString("base64") },
      { path: "css/a.css", dataBase64: b64("a{}") },
    ],
    "gist",
  );
  assert.equal(gist.problems.length, 2);
  assert.match(scanPublishFiles([{ path: "../x", dataBase64: b64("x") }], "folder").problems[0]!, /cannot be published/);
  assert.match(scanPublishFiles([], "folder").problems[0]!, /nothing/);
  assert.equal(publishSlug("My report: v2!"), "My-report-v2");
  assert.equal(normalizePublishBaseUrl("https://me.github.io/site/"), "https://me.github.io/site");
  assert.throws(() => normalizePublishBaseUrl("http://example.com"), /https/);
});

test("destinations: gist and folder validation, Drive folders found locally", async () => {
  await withRoot(async (root) => {
    const home = join(root, "home");
    await mkdir(join(home, "Library", "CloudStorage", "GoogleDrive-me@example.com", "My Drive"), { recursive: true });
    await mkdir(join(home, "Library", "CloudStorage", "OneDrive-Personal"), { recursive: true });
    await mkdir(join(root, "site"));
    const service = createPublishingService({ rootDir: join(root, "store"), homeDir: () => home });
    assert.deepEqual(await service.suggestFolders(), [
      { path: join(home, "Library", "CloudStorage", "GoogleDrive-me@example.com", "My Drive"), name: "Google Drive (me@example.com)" },
    ]);
    const gist = await service.addDestination({ kind: "gist" });
    assert.equal(gist.kind === "gist" && gist.host, "github.com");
    await assert.rejects(service.addDestination({ kind: "gist", host: "not a host" }), /GitHub host/);
    await assert.rejects(service.addDestination({ kind: "folder", path: join(root, "missing") }), /does not exist/);
    await assert.rejects(service.addDestination({ kind: "folder", path: "relative" }), /Choose a folder/);
    const folder = await service.addDestination({ kind: "folder", path: join(root, "site"), baseUrl: "https://me.github.io/site/" });
    assert.equal(folder.kind === "folder" && folder.baseUrl, "https://me.github.io/site");
    assert.equal((await service.listDestinations()).length, 2);
    await service.removeDestination({ id: gist.id });
    assert.deepEqual((await service.listDestinations()).map((d) => d.id), [folder.id]);
  });
});

test("gist publish and revoke through GitHub CLI: secret gist, redacted content, nothing without acceptance", async () => {
  await withRoot(async (root) => {
    const gh = await fakeGh(root);
    const service = createPublishingService({ rootDir: join(root, "store"), ghCommand: gh.script, homeDir: () => root, env: () => ({ PATH: process.env.PATH ?? "" }) });
    const destination = await service.addDestination({ kind: "gist" });
    const request = {
      destinationId: destination.id,
      title: "Fix the parser",
      subject: { type: "conversation" as const, taskId: "task-1" },
      files: [
        { path: "conversation.md", dataBase64: b64(`# Fix\nToken ${SECRET}\n`) },
        { path: "conversation.html", dataBase64: b64("<p>hi</p>") },
      ],
      acceptRedaction: false,
    };
    await assert.rejects(service.publish(request), /must be replaced/);
    assert.equal((await gh.calls()).filter((call) => call.args[0] === "api").length, 0, "nothing was sent");

    const record = await service.publish({ ...request, acceptRedaction: true });
    assert.equal(record.link, "https://gist.github.com/me/abc123");
    assert.deepEqual(record.target, { gistId: "abc123", host: "github.com" });
    const create = (await gh.calls()).find((call) => call.args[0] === "api")!;
    assert.deepEqual(create.args.slice(0, 4), ["api", "--method", "POST", "gists"]);
    assert.ok(create.args.includes("--hostname"));
    assert.equal(create.host, "github.com");
    assert.equal(create.prompt, "1");
    const body = JSON.parse(create.body!) as { public: boolean; files: Record<string, { content: string }> };
    assert.equal(body.public, false);
    assert.equal(body.files["conversation.md"]!.content, "# Fix\nToken [REDACTED]\n");
    assert.doesNotMatch(create.body!, /sk-proj/);
    const inputPath = create.args[create.args.indexOf("--input") + 1]!;
    await assert.rejects(readFile(inputPath), /ENOENT/, "the request body file is removed");

    const listed = await service.listPublications({ subject: { type: "conversation", taskId: "task-1" } });
    assert.equal(listed.length, 1);
    const revoked = await service.revoke({ id: record.id });
    assert.ok(revoked.revokedAt);
    const remove = (await gh.calls()).find((call) => call.args[2] === "DELETE")!;
    assert.deepEqual(remove.args.slice(0, 4), ["api", "--method", "DELETE", "gists/abc123"]);
    assert.equal((await service.revoke({ id: record.id })).revokedAt, revoked.revokedAt, "revoking twice changes nothing");
  });
});

test("a gist that is already gone counts as revoked", async () => {
  await withRoot(async (root) => {
    const gh = await fakeGh(root, { deleteStatus: "404" });
    const service = createPublishingService({ rootDir: join(root, "store"), ghCommand: gh.script, homeDir: () => root });
    const destination = await service.addDestination({ kind: "gist" });
    const record = await service.publish({
      destinationId: destination.id,
      title: "t",
      subject: { type: "conversation", taskId: "t" },
      files: [{ path: "conversation.md", dataBase64: b64("x") }],
      acceptRedaction: false,
    });
    assert.ok((await service.revoke({ id: record.id })).revokedAt);
  });
});

test("gist publish and revoke with a saved token against a fake GitHub API", async () => {
  await withRoot(async (root) => {
    const requests: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ method: request.method!, url: request.url!, auth: request.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
        if (request.method === "POST" && request.url === "/gists") {
          response.writeHead(201, { "content-type": "application/json" });
          response.end(JSON.stringify({ id: "tok456", html_url: "https://gist.github.com/me/tok456" }));
        } else if (request.method === "DELETE" && request.url === "/gists/tok456") {
          response.writeHead(204);
          response.end();
        } else {
          response.writeHead(404);
          response.end("{}");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const service = createPublishingService({
        rootDir: join(root, "store"),
        ghCommand: join(root, "no-gh-here"),
        homeDir: () => root,
        credentialStore: { load: async (key) => (key === "github:token:github.com" ? "ghp_testtoken" : null) },
        fetch: (input, init) => fetch(String(input).replace("https://api.github.com", `http://127.0.0.1:${port}`), init),
      });
      const destination = await service.addDestination({ kind: "gist" });
      const record = await service.publish({
        destinationId: destination.id,
        title: "Chart",
        subject: { type: "artifact", taskId: "t", artifactId: "a".repeat(24), versionHash: "b".repeat(64) },
        files: [{ path: "chart.svg", dataBase64: b64("<svg/>") }],
        acceptRedaction: false,
      });
      assert.equal(record.link, "https://gist.github.com/me/tok456");
      assert.equal(requests[0]!.auth, "Bearer ghp_testtoken");
      assert.equal((JSON.parse(requests[0]!.body) as { public: boolean }).public, false);
      await service.revoke({ id: record.id });
      assert.deepEqual(requests.map((r) => `${r.method} ${r.url}`), ["POST /gists", "DELETE /gists/tok456"]);

      const noAuth = createPublishingService({ rootDir: join(root, "store2"), ghCommand: join(root, "no-gh-here"), homeDir: () => root });
      const d2 = await noAuth.addDestination({ kind: "gist" });
      await assert.rejects(
        noAuth.publish({ destinationId: d2.id, title: "x", subject: { type: "conversation", taskId: "x" }, files: [{ path: "a.md", dataBase64: b64("a") }], acceptRedaction: false }),
        /Install GitHub CLI or add a GitHub token/,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("folder publish never overwrites; revoke removes unchanged files and keeps changed ones", async () => {
  await withRoot(async (root) => {
    const site = join(root, "site");
    await mkdir(site);
    const service = createPublishingService({ rootDir: join(root, "store"), homeDir: () => root, now: () => Date.UTC(2026, 8, 29, 12) });
    const destination = await service.addDestination({ kind: "folder", path: site, baseUrl: "https://me.github.io/site" });
    const request = {
      destinationId: destination.id,
      title: "Sales report",
      subject: { type: "artifact" as const, taskId: "t", artifactId: "a".repeat(24), versionHash: "c".repeat(64) },
      files: [
        { path: "index.html", dataBase64: b64("<link href=css/a.css><p>ok</p>") },
        { path: "css/a.css", dataBase64: b64("p{}") },
        { path: "img/x.png", dataBase64: Buffer.from([0x89, 0, 1]).toString("base64") },
      ],
      acceptRedaction: false,
    };
    const first = await service.publish(request);
    assert.equal(first.link, "https://me.github.io/site/Sales-report-2026-09-29/index.html");
    const folder = join(site, "Sales-report-2026-09-29");
    assert.equal(await readFile(join(folder, "css", "a.css"), "utf8"), "p{}");
    const second = await service.publish(request);
    assert.match(second.link, /Sales-report-2026-09-29-2\/index\.html$/);

    await writeFile(join(folder, "css", "a.css"), "p{color:red}");
    const revoked = await service.revoke({ id: first.id });
    assert.deepEqual(revoked.keptFiles, ["css/a.css"]);
    assert.deepEqual((await readdir(folder)).sort(), ["css"]);
    await service.revoke({ id: second.id });
    assert.deepEqual((await readdir(site)).sort(), ["Sales-report-2026-09-29"]);
  });
});

// Review findings F1 and F6 (scratch-ledger/verify-p5/probe-publish.mts).
test("the title is redacted before it becomes the gist description or folder name; secret file names are refused", async () => {
  await withRoot(async (root) => {
    const gh = await fakeGh(root);
    const service = createPublishingService({ rootDir: join(root, "store"), ghCommand: gh.script, homeDir: () => root });
    const gist = await service.addDestination({ kind: "gist" });
    const base = { subject: { type: "conversation" as const, taskId: "t" }, acceptRedaction: false };
    await assert.rejects(
      service.publish({ ...base, destinationId: gist.id, title: `Deploy with ${SECRET}`, files: [{ path: "a.md", dataBase64: b64("hello") }] }),
      /must be replaced/,
      "a secret only in the title still needs the redaction choice",
    );
    await assert.rejects(
      service.publish({ ...base, destinationId: gist.id, title: "t", files: [{ path: `notes-${SECRET}.md`, dataBase64: b64("hello") }] }),
      /contains a secret-like value/,
    );
    const record = await service.publish({ ...base, acceptRedaction: true, destinationId: gist.id, title: `Deploy with ${SECRET}`, files: [{ path: "a.md", dataBase64: b64("hello") }] });
    const create = (await gh.calls()).find((call) => call.args[0] === "api")!;
    const body = JSON.parse(create.body!) as { description: string };
    assert.equal(body.description, "Deploy with [REDACTED] (published from Orvlet)");
    assert.equal(record.title, "Deploy with [REDACTED]");
    assert.doesNotMatch(JSON.stringify(await gh.calls()), /sk-proj/);

    const site = join(root, "site");
    await mkdir(site);
    const folder = await service.addDestination({ kind: "folder", path: site, baseUrl: "https://me.github.io/site" });
    const published = await service.publish({ ...base, acceptRedaction: true, destinationId: folder.id, title: `Key ${SECRET}`, files: [{ path: "a.md", dataBase64: b64("x") }] });
    assert.doesNotMatch(published.link, /sk-proj/);
    assert.doesNotMatch((await readdir(site)).join(","), /sk-proj/);
  });
});

test("a gist answer whose link is not a gist of that host is deleted and refused", async () => {
  await withRoot(async (root) => {
    const log = join(root, "gh-log.jsonl");
    const script = join(root, "gh");
    await writeFile(
      script,
      `#!/usr/bin/env node
const fs = require("node:fs"); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
if (a[0] === "--version") { console.log("gh 2"); process.exit(0); }
if (a[2] === "POST") { console.log(JSON.stringify({ id: "abc", html_url: "javascript:alert(1)" })); process.exit(0); }
process.exit(0);
`,
    );
    await chmod(script, 0o755);
    const service = createPublishingService({ rootDir: join(root, "store"), ghCommand: script, homeDir: () => root });
    const gist = await service.addDestination({ kind: "gist" });
    await assert.rejects(
      service.publish({ destinationId: gist.id, title: "t", subject: { type: "conversation", taskId: "t" }, files: [{ path: "a.md", dataBase64: b64("x") }], acceptRedaction: false }),
      /unexpected gist link/,
    );
    assert.match(await readFile(log, "utf8"), /"DELETE","gists\/abc"/);
    assert.deepEqual(await service.listPublications(), []);
  });
});

test("folder revoke never follows a subfolder replaced by a symbolic link", async () => {
  await withRoot(async (root) => {
    const site = join(root, "site");
    const outside = join(root, "outside");
    await mkdir(site);
    await mkdir(outside);
    const service = createPublishingService({ rootDir: join(root, "store"), homeDir: () => root });
    const folder = await service.addDestination({ kind: "folder", path: site });
    const record = await service.publish({ destinationId: folder.id, title: "T", subject: { type: "conversation", taskId: "t" }, files: [{ path: "sub/x.txt", dataBase64: b64("same") }], acceptRedaction: false });
    const published = (record.target as { folder: string }).folder;
    await writeFile(join(outside, "x.txt"), "same");
    await rm(join(published, "sub"), { recursive: true });
    await symlink(outside, join(published, "sub"));
    const revoked = await service.revoke({ id: record.id });
    assert.deepEqual(await readdir(outside), ["x.txt"], "the file behind the link is untouched");
    assert.deepEqual(revoked.keptFiles, ["sub/x.txt"]);
  });
});
