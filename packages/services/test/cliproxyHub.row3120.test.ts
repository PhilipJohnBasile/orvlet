// Row 3120: the Host-side read-only CLIProxyAPI hub limits source
// (specs/cliproxy-hub-row3120.md). Run with:
// pnpm exec tsx --test packages/services/test/cliproxyHub.row3120.test.ts
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliproxyHubCredentialKey } from "@orvlet/shared/cliproxy-hub";
import { createSystemService } from "../src/system/systemService.js";

const KEY = "hub-management-key-0123456789";

interface ReceivedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

async function startHub(
  handler: (request: ReceivedRequest, response: import("node:http").ServerResponse) => void,
): Promise<{
  server: Server;
  url: string;
  requests: ReceivedRequest[];
  close: () => Promise<void>;
}> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const received = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
      };
      requests.push(received);
      handler(received, response);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test hub did not bind a port.");
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function fakeCredentials() {
  const values = new Map<string, string>();
  return {
    values,
    store: {
      load: async (key: string) => values.get(key) ?? null,
      loadStored: async (key: string) => values.get(key) ?? null,
      save: async (key: string, value: string) => void values.set(key, value),
      delete: async (key: string) => void values.delete(key),
    },
  };
}

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-cliproxy-hub-row3120-"));
  const credentials = fakeCredentials();
  const settingsPath = join(directory, "cliproxy-hub.json");
  const service = createSystemService({
    cliProxyHub: {
      credentialStore: credentials.store,
      settingsPath,
      timeoutMs: 1_000,
    },
  });
  return {
    directory,
    credentials,
    settingsPath,
    service,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

function authorized(request: ReceivedRequest): boolean {
  return request.headers.authorization === `Bearer ${KEY}`;
}

test("off by default; view and save contact nothing; manual Connect uses the exact key and shows reported windows", async () => {
  const context = await setup();
  const hub = await startHub((request, response) => {
    if (!authorized(request)) {
      response.writeHead(401, { "content-type": "application/json" }).end('{"error":"no"}');
      return;
    }
    if (request.url === "/v8/management/credentials") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          observed_at: "2026-11-06T12:00:00Z",
          files: [
            {
              id: "codex-one",
              auth_index: "idx-codex",
              name: "codex@example.com",
              provider: "codex",
              type: "codex",
              status: "ready",
              disabled: false,
              unavailable: false,
              quota: {
                observed_at: "2026-11-06T11:59:00Z",
                signals: {
                  "X-Codex-Primary-Used-Percent": "25",
                  "X-Codex-Primary-Window-Minutes": "300",
                  "X-Codex-Primary-Reset-At": "1760000000",
                },
              },
            },
            {
              id: "claude-one",
              auth_index: "idx-claude",
              name: "Claude",
              provider: "claude",
              quota_plugin_id: "claude-quota",
            },
            {
              id: "gemini-one",
              auth_index: "idx-gemini",
              name: "Gemini",
              provider: "gemini",
            },
          ],
        }),
      );
      return;
    }
    if (request.url === "/v8/management/plugins/claude-quota/quota?auth_index=idx-claude") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          subscription: { plan: "Pro" },
          groups: [
            {
              displayName: "Claude limits",
              buckets: [
                { window: "5h", remainingFraction: 0.6, resetTime: "2026-11-06T17:00:00Z" },
                { window: "7d", remainingFraction: 0.2, resetTime: "2026-11-13T00:00:00Z" },
              ],
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
  });
  try {
    const initial = await context.service.getCliProxyHubSettings!();
    assert.equal(initial.enabled, false);
    assert.equal(initial.url, "");
    assert.equal(initial.hasManagementKey, false);
    assert.equal(hub.requests.length, 0, "opening Settings contacts nothing");

    const saved = await context.service.saveCliProxyHubSettings!({
      enabled: false,
      url: `${hub.url}/v8/management`,
      managementKey: KEY,
    });
    assert.equal(saved.url, hub.url);
    assert.equal(saved.hasManagementKey, true);
    assert.equal(hub.requests.length, 0, "saving contacts nothing");
    const settingsText = await readFile(context.settingsPath, "utf8");
    assert.equal(settingsText.includes(KEY), false, "the key is never in the settings file");
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(hub.url)), KEY);

    const disabledRead = await context.service.readCliProxyHubLimits!();
    assert.equal(disabledRead.status, "disabled");
    assert.equal(hub.requests.length, 0, "a disabled hub is not contacted");

    const enabled = await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
    });
    assert.equal(enabled.enabled, true);
    assert.equal(hub.requests.length, 0, "enabling contacts nothing");

    const result = await context.service.readCliProxyHubLimits!();
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    assert.equal(result.snapshot.source, "cliproxyapi-hub");
    assert.equal(result.snapshot.hubUrl, hub.url);
    assert.deepEqual(
      hub.requests.map((request) => `${request.method} ${request.url}`),
      [
        "GET /v8/management/credentials",
        "GET /v8/management/plugins/claude-quota/quota?auth_index=idx-claude",
      ],
      "the account list plus one read-only quota request for the account that advertises one",
    );
    assert.equal(
      hub.requests.every((request) => authorized(request)),
      true,
    );
    assert.equal(
      hub.requests.some((request) =>
        /reset|cooldown|redeem|usage\/queue|oauth|config/iu.test(request.url),
      ),
      false,
      "no reset, redemption or mutating management operation",
    );
    assert.equal(
      hub.requests.every((request) => request.method === "GET"),
      true,
    );
    assert.equal(JSON.stringify(result.snapshot).includes(KEY), false);

    const byName = new Map(result.snapshot.accounts.map((account) => [account.name, account]));
    assert.equal(byName.size, 3);
    assert.equal(byName.get("codex@example.com")?.provider, "codex");
    assert.equal(byName.get("codex@example.com")?.windows[0]?.name, "5h");
    assert.equal(byName.get("codex@example.com")?.windows[0]?.remainingFraction, 0.75);
    assert.equal(byName.get("Claude")?.windows[0]?.name, "Claude limits · 5h");
    assert.equal(byName.get("Claude")?.windows[0]?.remainingFraction, 0.6);
    assert.equal(byName.get("Gemini")?.windows.length, 0);
    assert.match(byName.get("Gemini")?.note ?? "", /no usage windows/u);
  } finally {
    await hub.close();
    await context.close();
  }
});

test("401, malformed JSON and redirects fail without exposing the key or retrying", async () => {
  const context = await setup();
  let mode: "401" | "malformed" | "redirect" | "404" = "401";
  const hub = await startHub((_request, response) => {
    if (mode === "401") {
      response.writeHead(401, { "content-type": "application/json" }).end('{"error":"denied"}');
      return;
    }
    if (mode === "malformed") {
      response.writeHead(200, { "content-type": "application/json" }).end("not json");
      return;
    }
    if (mode === "404") {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    response.writeHead(302, { location: "http://127.0.0.1:9/should-not-be-reached" }).end();
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    const denied = await context.service.readCliProxyHubLimits!();
    assert.equal(denied.status, "failed");
    if (denied.status === "failed") {
      assert.match(denied.problem, /HTTP 401/u);
      assert.equal(denied.problem.includes(KEY), false);
    }

    mode = "malformed";
    const malformed = await context.service.readCliProxyHubLimits!();
    assert.equal(malformed.status, "failed");
    if (malformed.status === "failed") assert.match(malformed.problem, /not valid JSON/u);

    mode = "redirect";
    const redirect = await context.service.readCliProxyHubLimits!();
    assert.equal(redirect.status, "failed");
    if (redirect.status === "failed") assert.match(redirect.problem, /redirects are refused/u);

    mode = "404";
    const missingV8 = await context.service.readCliProxyHubLimits!();
    assert.equal(missingV8.status, "failed");
    if (missingV8.status === "failed") {
      assert.match(missingV8.problem, /v8 management API is unavailable/u);
    }

    assert.equal(
      hub.requests.length,
      4,
      "each manual read makes one account-list request; a failure is not retried",
    );
    assert.equal(
      hub.requests.some((request) => request.url.includes("should-not-be-reached")),
      false,
      "the redirect target is never contacted",
    );
  } finally {
    await hub.close();
    await context.close();
  }
});

test("one account's quota failure is reported without hiding the other accounts", async () => {
  const context = await setup();
  const hub = await startHub((request, response) => {
    if (!authorized(request)) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/v8/management/credentials") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          files: [
            {
              auth_index: "idx-good",
              name: "Good",
              provider: "claude",
              quota_plugin_id: "good-quota",
            },
            {
              auth_index: "idx-bad",
              name: "Bad",
              provider: "claude",
              quota_plugin_id: "bad-quota",
            },
          ],
        }),
      );
      return;
    }
    if (request.url === "/v8/management/plugins/good-quota/quota?auth_index=idx-good") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          groups: [{ displayName: "Claude", buckets: [{ window: "5h", remainingFraction: 0.5 }] }],
        }),
      );
      return;
    }
    if (request.url === "/v8/management/plugins/bad-quota/quota?auth_index=idx-bad") {
      response.writeHead(500, { "content-type": "application/json" }).end('{"error":"boom"}');
      return;
    }
    response.writeHead(404).end();
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    const result = await context.service.readCliProxyHubLimits!();
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    const byName = new Map(result.snapshot.accounts.map((account) => [account.name, account]));
    assert.equal(byName.get("Good")?.windows[0]?.remainingFraction, 0.5);
    assert.equal(byName.get("Bad")?.windows.length, 0);
    assert.match(byName.get("Bad")?.note ?? "", /did not report this account's quota.*HTTP 500/u);
    assert.equal(hub.requests.length, 3, "one list read and one quota read per account");
  } finally {
    await hub.close();
    await context.close();
  }
});

test("the key is origin-scoped, a new origin needs its own key, and removal deletes the secret", async () => {
  const context = await setup();
  const first = "http://127.0.0.1:8317";
  const second = "http://127.0.0.1:8318";
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: first,
      managementKey: KEY,
    });
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(first)), KEY);

    await assert.rejects(
      context.service.saveCliProxyHubSettings!({ enabled: true, url: second }),
      /Enter the management key for the new hub URL/u,
    );
    assert.equal(
      context.credentials.values.get(cliproxyHubCredentialKey(first)),
      KEY,
      "the old key stays when the new origin is refused",
    );
    assert.equal(context.credentials.values.size, 1);

    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: second,
      managementKey: `${KEY}-two`,
    });
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(first)), undefined);
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(second)), `${KEY}-two`);

    const removed = await context.service.removeCliProxyHubSettings!();
    assert.equal(removed.enabled, false);
    assert.equal(removed.url, "");
    assert.equal(removed.hasManagementKey, false);
    assert.equal(context.credentials.values.size, 0);
    const read = await context.service.readCliProxyHubLimits!();
    assert.equal(read.status, "disabled");
  } finally {
    await context.close();
  }
});

test("renderer credential RPC cannot read, replace, or delete the hub key", async () => {
  const { createRendererCredentialService } =
    await import("../src/credential/credentialService.js");
  const credentials = fakeCredentials();
  const key = cliproxyHubCredentialKey("http://127.0.0.1:8317");
  credentials.values.set(key, KEY);
  const renderer = createRendererCredentialService(credentials.store);
  await assert.rejects(renderer.load(key), /private to the Host/u);
  await assert.rejects(renderer.save(key, "replacement"), /private to the Host/u);
  await assert.rejects(renderer.delete(key), /private to the Host/u);
  assert.equal(credentials.values.get(key), KEY);
});

test("key removal while enabled is rejected and failed settings writes restore both origins' exact prior keys", async () => {
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const context = await setup();
  const first = "http://127.0.0.1:8317";
  const second = "http://127.0.0.1:8318";
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: first,
      managementKey: KEY,
    });
    const original = await readFile(context.settingsPath, "utf8");
    await assert.rejects(
      context.service.saveCliProxyHubSettings!({ enabled: true, url: first, managementKey: null }),
      /Enter the hub management key/u,
    );
    context.credentials.values.set(cliproxyHubCredentialKey(second), "preexisting-second-key");
    const access = createCliProxyHubAccess({
      credentialStore: context.credentials.store,
      settingsPath: context.settingsPath,
      writeSettingsFile: async () => {
        throw new Error(`write failed ${KEY}`);
      },
    });
    for (const url of [first, second]) {
      const error = await access
        .save({ enabled: true, url, managementKey: "new-key" })
        .catch((error: Error) => error);
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(KEY), false);
      assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(first)), KEY);
      assert.equal(
        context.credentials.values.get(cliproxyHubCredentialKey(second)),
        "preexisting-second-key",
      );
      assert.equal(await readFile(context.settingsPath, "utf8"), original);
    }
  } finally {
    await context.close();
  }
});

test("post-commit old-key cleanup failure keeps the new committed key; failed removal restores it", async () => {
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const context = await setup();
  const first = "http://127.0.0.1:8317";
  const second = "http://127.0.0.1:8318";
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: first,
      managementKey: KEY,
    });
    const access = createCliProxyHubAccess({
      settingsPath: context.settingsPath,
      credentialStore: {
        ...context.credentials.store,
        delete: async (key) => {
          if (key === cliproxyHubCredentialKey(first)) throw new Error(KEY);
          await context.credentials.store.delete(key);
        },
      },
    });
    await assert.rejects(
      access.save({ enabled: true, url: second, managementKey: "second-key" }),
      /new hub was saved/u,
    );
    assert.equal(JSON.parse(await readFile(context.settingsPath, "utf8")).url, second);
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(second)), "second-key");
    const remover = createCliProxyHubAccess({
      settingsPath: context.settingsPath,
      credentialStore: context.credentials.store,
      deleteSettingsFile: async () => {
        throw new Error(KEY);
      },
    });
    await assert.rejects(remover.remove(), /could not be removed/u);
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(second)), "second-key");
  } finally {
    await context.close();
  }
});

test("credential failures never echo exception secrets, and explicit reads resolve stored references only in Host", async () => {
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const context = await setup();
  const hub = await startHub((request, response) => {
    assert.equal(authorized(request), true);
    response.end('{"files":[]}');
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    let loads = 0;
    const referenceAccess = createCliProxyHubAccess({
      settingsPath: context.settingsPath,
      credentialStore: {
        ...context.credentials.store,
        loadStored: async () => "op://vault/hub/key",
        load: async () => {
          loads++;
          return KEY;
        },
      },
    });
    assert.equal((await referenceAccess.view()).hasManagementKey, true);
    assert.equal(loads, 0);
    assert.equal((await referenceAccess.readLimits()).status, "ok");
    assert.equal(loads, 1);
    const failing = createCliProxyHubAccess({
      settingsPath: context.settingsPath,
      credentialStore: {
        ...context.credentials.store,
        load: async () => {
          throw new Error(KEY);
        },
        loadStored: async () => {
          throw new Error(KEY);
        },
      },
    });
    await assert.rejects(failing.view(), (error: Error) => !error.message.includes(KEY));
    const result = await failing.readLimits();
    assert.equal(result.status, "failed");
    assert.equal(JSON.stringify(result).includes(KEY), false);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
    await context.close();
  }
});

test("redirect target receives no request; key appears only in authorization, never URL or another header", async () => {
  const context = await setup();
  const target = await startHub((_request, response) => response.end('{"files":[]}'));
  const hub = await startHub((request, response) => {
    assert.equal(authorized(request), true);
    assert.equal(request.url.includes(KEY), false);
    for (const [name, value] of Object.entries(request.headers)) {
      if (name !== "authorization") assert.equal(String(value).includes(KEY), false);
    }
    response.writeHead(307, { location: `${target.url}/egress` }).end();
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    assert.equal((await context.service.readCliProxyHubLimits!()).status, "failed");
    assert.equal(target.requests.length, 0);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
    await target.close();
    await context.close();
  }
});

test("hub-echoed key is redacted and cannot enter plugin request URLs", async () => {
  const context = await setup();
  const hub = await startHub((request, response) => {
    if (request.url === "/v8/management/credentials")
      response.end(
        JSON.stringify({
          files: [
            {
              auth_index: KEY,
              name: `account ${KEY}`,
              provider: "codex",
              quota_plugin_id: KEY,
            },
          ],
        }),
      );
    else response.writeHead(404).end();
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    const result = await context.service.readCliProxyHubLimits!();
    assert.equal(result.status, "ok");
    assert.equal(JSON.stringify(result).includes(KEY), false);
    assert.equal(hub.requests.length, 1);
  } finally {
    await hub.close();
    await context.close();
  }
});

test("oversized and timed-out responses fail once without a retry", async () => {
  const context = await setup();
  let mode = "large";
  const hub = await startHub((_request, response) => {
    if (mode === "large") response.end(" ".repeat(2 * 1024 * 1024 + 1));
    // Deliberately leave the timeout response open; no timers or background retries.
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    assert.equal((await context.service.readCliProxyHubLimits!()).status, "failed");
    mode = "timeout";
    const result = await context.service.readCliProxyHubLimits!();
    assert.equal(result.status, "failed");
    assert.equal(hub.requests.length, 2);
  } finally {
    hub.server.closeAllConnections();
    await hub.close();
    await context.close();
  }
});

test("hub settings use the production credential service's encrypted persistence and fail closed without encryption", async () => {
  const { createCredentialService } = await import("../src/credential/credentialService.js");
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const { createCipheriv, createDecipheriv, randomBytes } = await import("node:crypto");
  const directory = await mkdtemp(join(tmpdir(), "orvlet-hub-cipher-"));
  const filePath = join(directory, "credentials.json");
  const settingsPath = join(directory, "hub.json");
  // Synthetic encryption port only; genuine safeStorage/Keychain remains a parent runtime gate.
  const cipherKey = randomBytes(32);
  const store = createCredentialService({
    filePath,
    encryption: {
      encrypt: async (text) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", cipherKey, iv);
        const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
      },
      decrypt: async (text) => {
        const bytes = Buffer.from(text, "base64");
        const cipher = createDecipheriv("aes-256-gcm", cipherKey, bytes.subarray(0, 12));
        cipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
      },
    },
  });
  try {
    await store.save("unrelated", "keep-this");
    const access = createCliProxyHubAccess({ settingsPath, credentialStore: store });
    const url = "http://127.0.0.1:8317";
    await access.save({ enabled: true, url, managementKey: KEY });
    assert.equal(await store.load(cliproxyHubCredentialKey(url)), KEY);
    assert.equal((await readFile(filePath, "utf8")).includes(KEY), false);
    assert.equal((await readFile(settingsPath, "utf8")).includes(KEY), false);
    const previousSettings = await readFile(settingsPath, "utf8");
    const previousCredentials = await readFile(filePath, "utf8");
    const locked = createCliProxyHubAccess({
      settingsPath,
      credentialStore: createCredentialService({ filePath }),
    });
    await assert.rejects(locked.save({ enabled: true, url, managementKey: "replacement" }));
    assert.equal(await readFile(settingsPath, "utf8"), previousSettings);
    assert.equal(await readFile(filePath, "utf8"), previousCredentials);
    await access.remove();
    assert.equal(await store.load("unrelated"), "keep-this");
    assert.equal(await store.load(cliproxyHubCredentialKey(url)), null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("editing the settings file cannot send the saved key to another origin", async () => {
  const { writeFile } = await import("node:fs/promises");
  const context = await setup();
  const hub = await startHub((_request, response) => response.end('{"files":[]}'));
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: "http://127.0.0.1:8317",
      managementKey: KEY,
    });
    await writeFile(
      context.settingsPath,
      JSON.stringify({ version: 1, enabled: true, url: hub.url }),
    );
    assert.equal((await context.service.readCliProxyHubLimits!()).status, "not-configured");
    assert.equal(hub.requests.length, 0);
  } finally {
    await hub.close();
    await context.close();
  }
});

test("removal waits for the admitted read before deleting its key and no read replays after removal", async () => {
  const context = await setup();
  let admitted!: () => void;
  const admission = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  let release!: () => void;
  const completion = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hub = await startHub((_request, response) => {
    admitted();
    void completion.then(() => response.end('{"files":[]}'));
  });
  try {
    await context.service.saveCliProxyHubSettings!({
      enabled: true,
      url: hub.url,
      managementKey: KEY,
    });
    const read = context.service.readCliProxyHubLimits!();
    await admission;
    const remove = context.service.removeCliProxyHubSettings!();
    assert.equal(context.credentials.values.get(cliproxyHubCredentialKey(hub.url)), KEY);
    release();
    assert.equal((await read).status, "ok");
    await remove;
    assert.equal(context.credentials.values.size, 0);
    assert.equal((await context.service.readCliProxyHubLimits!()).status, "disabled");
    assert.equal(hub.requests.length, 1);
  } finally {
    release();
    await hub.close();
    await context.close();
  }
});

test("a management key pasted into the URL path is refused before persistence", async () => {
  const context = await setup();
  try {
    await assert.rejects(
      context.service.saveCliProxyHubSettings!({
        enabled: true,
        url: `http://127.0.0.1:8317/${KEY}`,
        managementKey: KEY,
      }),
      /key field/u,
    );
    assert.equal(context.credentials.values.size, 0);
    await assert.rejects(readFile(context.settingsPath), { code: "ENOENT" });
  } finally {
    await context.close();
  }
});

test("overall hub deadline stops account admission and releases queued removal", async () => {
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const context = await setup();
  let signalFirst!: () => void;
  const first = new Promise<void>((resolve) => { signalFirst = resolve; });
  let attempted = 0;
  const keepAlive = setInterval(() => {}, 1000);
  const access = createCliProxyHubAccess({ settingsPath: context.settingsPath, credentialStore: context.credentials.store, timeoutMs: 40, readTimeoutMs: 70,
    fetch: async (input, init) => {
      if (String(input).endsWith("/credentials")) return new Response(JSON.stringify({ files: Array.from({ length: 4 }, (_, i) => ({ auth_index: String(i), name: `Account ${i}`, provider: "codex", quota_plugin_id: `plugin-${i}` })) }));
      attempted++; signalFirst();
      return new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(new DOMException("Aborted", "AbortError"));
        else signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
  });
  try {
    await access.save({ enabled: true, url: "http://127.0.0.1:8317", managementKey: KEY });
    const read = access.readLimits(); await first;
    const removed = access.remove();
    const result = await read; await removed;
    assert.ok(attempted <= 2, `overall deadline must stop new requests, saw ${attempted}`);
    assert.equal(result.status, "ok");
    if (result.status === "ok") assert.equal(result.snapshot.incomplete?.reason, "deadline");
    assert.equal((await access.view()).enabled, false);
  } finally { clearInterval(keepAlive); await context.close(); }
});

test("hub account/request budget reports omitted accounts explicitly", async () => {
  const { createCliProxyHubAccess } = await import("../src/system/cliproxyHub.js");
  const context = await setup();
  const access = createCliProxyHubAccess({ settingsPath: context.settingsPath, credentialStore: context.credentials.store,
    fetch: async () => new Response(JSON.stringify({ files: Array.from({ length: 60 }, (_, i) => ({ auth_index: String(i), name: `Account ${i}`, provider: "codex" })) })),
  });
  try {
    await access.save({ enabled: true, url: "http://127.0.0.1:8317", managementKey: KEY });
    const result = await access.readLimits(); assert.equal(result.status, "ok");
    if (result.status === "ok") {
      assert.equal(result.snapshot.accounts.length, 50);
      assert.deepEqual(result.snapshot.incomplete, { reason: "account-limit", omittedAccounts: 10 });
    }
  } finally { await context.close(); }
});
