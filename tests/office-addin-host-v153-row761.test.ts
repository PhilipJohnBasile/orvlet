import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { request as httpsRequest } from "node:https";
import test from "node:test";
import vm from "node:vm";

import { OfficeAddinHostV153Row761 } from "../packages/desktop/src/main/officeAddinHostV153Row761.js";
import {
  ensureOfficeAddinCertificateV153Row761,
  installOfficeAddinManifestV153Row761,
  officeAddinManifestPathsV153Row761,
  officeAddinManifestIsInstalledV153Row761,
} from "../packages/desktop/src/main/officeAddinSetupV153Row761.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const assets = join(repoRoot, "packages/desktop/resources/office-addin-v153-row761");
const handoff = {
  version: 1,
  requestId: randomUUID(),
  documentId: randomUUID(),
  host: "Word",
  revision: 1,
};

function request(input: {
  port: number;
  connectHost?: string;
  path: string;
  method?: string;
  origin?: string;
  fetchSite?: string;
  host?: string;
  contentType?: string;
  body?: string;
}): Promise<{ status: number; body: string; contentType?: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: input.connectHost ?? "127.0.0.1",
        port: input.port,
        path: input.path,
        method: input.method ?? "GET",
        rejectUnauthorized: false,
        servername: "localhost",
        headers: {
          host: input.host ?? `localhost:${input.port}`,
          ...(input.origin ? { origin: input.origin } : {}),
          ...(input.fetchSite ? { "sec-fetch-site": input.fetchSite } : {}),
          ...(input.contentType ? { "content-type": input.contentType } : {}),
          ...(input.body ? { "content-length": Buffer.byteLength(input.body) } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            ...(typeof response.headers["content-type"] === "string"
              ? { contentType: response.headers["content-type"] }
              : {}),
          }),
        );
      },
    );
    req.on("error", reject);
    if (input.body) req.write(input.body);
    req.end();
  });
}

test("localhost certificate is per-user, has a localhost SAN and restrictive key permissions", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-office-cert-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const certificate = await ensureOfficeAddinCertificateV153Row761(home);
  assert.match(certificate.cert, /BEGIN CERTIFICATE/u);
  assert.match(certificate.key, /BEGIN (RSA )?PRIVATE KEY/u);
  assert.equal((await stat(certificate.privateKeyPath)).mode & 0o077, 0);
  const reused = await ensureOfficeAddinCertificateV153Row761(home);
  assert.equal(reused.cert, certificate.cert);
  assert.equal(reused.key, certificate.key);
});

test("Office manifest installs only to the selected host folders and preserves a conflicting file", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-office-manifest-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const manifest = await readFile(join(assets, "manifest.xml"), "utf8");
  const result = await installOfficeAddinManifestV153Row761({
    homeDirectory: home,
    appIds: ["word", "powerpoint"],
    manifest,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.manifestPaths.length, 2);
  assert.ok(
    await officeAddinManifestIsInstalledV153Row761({
      homeDirectory: home,
      appIds: ["word", "excel"],
      manifest,
    }),
  );
  assert.equal(officeAddinManifestPathsV153Row761(home, ["excel"]).length, 1);
  assert.deepEqual(
    await installOfficeAddinManifestV153Row761({ homeDirectory: home, appIds: [], manifest }),
    {
      ok: false,
      problem: "Install Word, Excel, or PowerPoint before setting up the Orvlet add-in.",
    },
  );

  const excelManifest = officeAddinManifestPathsV153Row761(home, ["excel"])[0]!;
  await mkdir(dirname(excelManifest), { recursive: true });
  await symlink(result.manifestPaths[0]!, excelManifest);
  assert.equal(
    await officeAddinManifestIsInstalledV153Row761({
      homeDirectory: home,
      appIds: ["excel"],
      manifest,
    }),
    false,
  );

  const conflict = result.manifestPaths[0]!;
  await writeFile(conflict, "user-owned manifest", "utf8");
  const retry = await installOfficeAddinManifestV153Row761({
    homeDirectory: home,
    appIds: ["word", "powerpoint"],
    manifest,
  });
  assert.deepEqual(retry, {
    ok: false,
    problem:
      "An Office add-in manifest with this name already exists and differs from Orvlet's. Remove it in Office before retrying.",
  });
  assert.equal(await readFile(conflict, "utf8"), "user-owned manifest");
});

test("task-pane host binds loopback, validates Office origin and workspace identity, and never logs the prompt", async (t) => {
  const userData = await mkdtemp(join(tmpdir(), "orvlet-office-host-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const certificate = await ensureOfficeAddinCertificateV153Row761(userData);
  const seen: Array<{ workspace: string; prompt: string }> = [];
  const host = new OfficeAddinHostV153Row761({
    ...certificate,
    assetDirectory: assets,
    port: 0,
    listWorkspaces: async () => [
      { workspace: "remote:session-8", name: "Remote workspace" },
      { workspace: "/work/local", name: "Local workspace" },
    ],
    ask: async (workspace, prompt) => {
      seen.push({ workspace, prompt });
      return { status: "started", taskId: "task-1" };
    },
  });
  await host.start();
  t.after(() => host.stop());
  const origin = new URL(host.origin!);
  const port = Number(origin.port);
  assert.equal(origin.hostname, "localhost");
  const interfaceIp = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
  if (interfaceIp) {
    await assert.rejects(request({ connectHost: interfaceIp, port, path: "/taskpane.html" }));
  }

  const html = await request({ port, path: "/taskpane.html" });
  assert.equal(html.status, 200);
  assert.match(html.contentType ?? "", /^text\/html/u);
  assert.match(html.body, /officeapis\.public\.onecdn\.static\.microsoft\/1\/office\.js/u);
  assert.match(html.body, /Read selection/u);

  const workspaces = await request({
    port,
    path: "/api/workspaces",
    origin: origin.origin,
    fetchSite: "same-origin",
  });
  assert.equal(workspaces.status, 200);
  assert.deepEqual(JSON.parse(workspaces.body).workspaces, [
    { workspace: "remote:session-8", name: "Remote workspace" },
    { workspace: "/work/local", name: "Local workspace" },
  ]);

  const payload = JSON.stringify({
    workspace: "remote:session-8",
    prompt: "Summarize this selected text.",
    handoff,
  });
  const started = await request({
    port,
    path: "/api/ask",
    method: "POST",
    origin: origin.origin,
    fetchSite: "same-origin",
    contentType: "application/json",
    body: payload,
  });
  assert.equal(started.status, 200);
  assert.deepEqual(JSON.parse(started.body), {
    status: "started",
    taskId: "task-1",
    workspace: "remote:session-8",
    handoff,
  });
  assert.deepEqual(seen, [
    { workspace: "remote:session-8", prompt: "Summarize this selected text." },
  ]);

  for (const invalid of [
    undefined,
    { ...handoff, version: 2 },
    { ...handoff, documentId: "file.docx" },
    { ...handoff, extra: true },
  ]) {
    const refused = await request({
      port,
      path: "/api/ask",
      method: "POST",
      origin: origin.origin,
      fetchSite: "same-origin",
      contentType: "application/json",
      body: JSON.stringify({ workspace: "remote:session-8", prompt: "request", handoff: invalid }),
    });
    assert.equal(refused.status, 400);
    assert.equal(seen.length, 1, "invalid provenance cannot reach admission");
  }

  const crossOrigin = await request({
    port,
    path: "/api/ask",
    method: "POST",
    origin: "https://untrusted.example",
    fetchSite: "cross-site",
    contentType: "application/json",
    body: payload,
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(seen.length, 1);

  const wrongHost = await request({
    port,
    path: "/api/workspaces",
    host: `untrusted.example:${port}`,
    origin: origin.origin,
    fetchSite: "same-origin",
  });
  assert.equal(wrongHost.status, 421);
  const oversized = await request({
    port,
    path: "/api/ask",
    method: "POST",
    origin: origin.origin,
    fetchSite: "same-origin",
    contentType: "application/json",
    body: JSON.stringify({ workspace: "/work/local", prompt: "x".repeat(20_001), handoff }),
  });
  assert.equal(oversized.status, 400);
  assert.equal(seen.length, 1);
  assert.equal((await request({ port, path: "/%2e%2e/manifest.xml" })).status, 404);
  await host.stop();
});

test("closing the Main-owned host aborts a pending Office Ask before a task can start", async (t) => {
  const userData = await mkdtemp(join(tmpdir(), "orvlet-office-cancel-"));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const certificate = await ensureOfficeAddinCertificateV153Row761(userData);
  let receivedSignal: AbortSignal | undefined;
  let markAskReceived: (() => void) | undefined;
  const askReceived = new Promise<void>((resolve) => {
    markAskReceived = resolve;
  });
  const host = new OfficeAddinHostV153Row761({
    ...certificate,
    assetDirectory: assets,
    port: 0,
    listWorkspaces: async () => [{ workspace: "/work/local", name: "Local workspace" }],
    ask: async (_workspace, _prompt, signal) => {
      receivedSignal = signal;
      markAskReceived?.();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { status: "refused", problem: "The request was cancelled." };
    },
  });
  await host.start();
  t.after(() => host.stop());
  const port = Number(new URL(host.origin!).port);
  const requestPromise = request({
    port,
    path: "/api/ask",
    method: "POST",
    origin: host.origin!,
    fetchSite: "same-origin",
    contentType: "application/json",
    body: JSON.stringify({ workspace: "/work/local", prompt: "Summarize the selection.", handoff }),
  }).catch(() => null);
  await askReceived;
  await host.stop();
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(await requestPromise, null);
});

test("Office.js pane reads and replaces selection only on explicit clicks and sends the exact workspace key", async () => {
  class FakeElement {
    value = "";
    textContent = "";
    disabled = false;
    options: FakeElement[] = [];
    listeners = new Map<string, () => unknown>();
    addEventListener(name: string, listener: () => unknown) {
      this.listeners.set(name, listener);
    }
    append(option: FakeElement) {
      this.options.push(option);
      if (!this.value) this.value = option.value;
    }
    replaceChildren() {
      this.options = [];
      this.value = "";
    }
    click() {
      return this.listeners.get("click")?.();
    }
  }
  const ids = [
    "result",
    "task-identity",
    "office-status",
    "selection",
    "insert-text",
    "workspace",
    "request",
    "read-selection",
    "ask-orvlet",
    "replace-selection",
  ];
  const elements = new Map(ids.map((id) => [id, new FakeElement()]));
  elements.get("request")!.value = "Summarize the selection";
  const calls: Array<{ method: string; value: unknown }> = [];
  let ready: ((info: { host: string }) => void) | undefined;
  const officeDocument = {
    getSelectedDataAsync: (
      _type: string,
      callback: (result: { status: string; value: string }) => void,
    ) => {
      calls.push({ method: "read", value: null });
      callback({ status: "succeeded", value: "Quarterly results" });
    },
    setSelectedDataAsync: (
      text: string,
      options: unknown,
      callback: (result: { status: string }) => void,
    ) => {
      calls.push({ method: "replace", value: { text, options } });
      callback({ status: "succeeded" });
    },
  };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const sandbox = {
    document: {
      getElementById: (id: string) => elements.get(id)!,
      createElement: () => new FakeElement(),
    },
    window: {
      Office: {
        context: { document: officeDocument, host: "Word" },
        CoercionType: { Text: "text" },
        AsyncResultStatus: { Succeeded: "succeeded" },
        onReady(callback: typeof ready) {
          ready = callback;
        },
      },
    },
    fetch: async (url: string, init?: RequestInit) => {
      requests.push({ url, ...(init ? { init } : {}) });
      if (url === "/api/workspaces") {
        return {
          ok: true,
          json: async () => ({
            workspaces: [{ workspace: "remote:session-8", name: "Remote workspace" }],
          }),
        };
      }
      const sent = JSON.parse(String(init?.body));
      return {
        ok: true,
        json: async () => ({
          status: "started",
          taskId: "task-1",
          workspace: sent.workspace,
          handoff: sent.handoff,
        }),
      };
    },
    crypto: { randomUUID },
    AbortController,
    Promise,
    Error,
    JSON,
    String,
    Array,
    Set,
  };
  const source = await readFile(join(assets, "taskpane.js"), "utf8");
  vm.runInNewContext(source, sandbox, { filename: "taskpane.js" });
  ready?.({ host: "Word" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(elements.get("office-status")!.textContent, "Word is connected");
  assert.equal(requests[0]?.url, "/api/workspaces");
  assert.equal(requests[0]?.init?.credentials, "omit");
  assert.equal(calls.length, 0);

  await elements.get("read-selection")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    calls.map((call) => call.method),
    ["read"],
  );
  assert.equal(elements.get("selection")!.value, "Quarterly results");

  await elements.get("ask-orvlet")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    calls.map((call) => call.method),
    ["read"],
  );
  const ask = requests[1]!.init!;
  assert.equal(requests[1]!.url, "/api/ask");
  assert.equal(ask.method, "POST");
  assert.equal(ask.credentials, "omit");
  const sent = JSON.parse(String(ask.body));
  assert.equal(sent.handoff.version, 1);
  assert.equal(sent.handoff.host, "Word");
  assert.equal(typeof sent.handoff.documentId, "string");
  assert.deepEqual(
    { workspace: sent.workspace, prompt: sent.prompt },
    {
      workspace: "remote:session-8",
      prompt:
        "The user is working in Microsoft Word and asks: Summarize the selection\n\nSelected Office text, supplied by the user:\nQuarterly results",
    },
  );

  elements.get("insert-text")!.value = "Reviewed summary";
  await elements.get("replace-selection")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    calls.map((call) => call.method),
    ["read", "replace"],
  );
  assert.equal((calls[1]!.value as { text: string }).text, "Reviewed summary");
});
