// Disposable loopback management peer and Host credential port; no provider/account or app launch.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { createSystemService } from "../../services/src/system/systemService.js";
import { cliproxyHubCredentialKey } from "@orvlet/shared/cliproxy-hub";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { CliProxyHubSettings } from "../src/settings/CliProxyHubSettings.js";
import { CliProxyHubLimitsSection } from "../src/session-diagnostics/CliProxyHubLimitsSection.js";

const doc = testDom.window.document;
const pause = () => new Promise((r) => setTimeout(r, 5));
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await act(pause);
  assert.ok(check(), "the admitted UI/Host operation completed");
}
async function click(id: string) {
  const button = doc.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  assert.ok(button); assert.equal(button.disabled, false);
  await act(async () => { button.click(); await pause(); });
}
async function type(id: string, value: string) {
  await act(async () => {
    const input = doc.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    await pause();
  });
}

test("Settings controls persist Host-only hub credentials and manual Limits reads display real reported windows", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-hub-composition-"));
  const key = "disposable-management-fixture-key";
  const credentials = new Map<string, string>();
  const requests: Array<{ method: string; path: string; authorized: boolean }> = [];
  let fail = false;
  const server = createServer((request, response) => {
    requests.push({ method: request.method!, path: request.url!, authorized: request.headers.authorization === `Bearer ${key}` });
    assert.equal(request.headers.authorization === `Bearer ${key}`, true, "the Host selected the exact origin credential");
    if (fail) { response.writeHead(401).end(); return; }
    if (request.url === "/v8/management/credentials") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ files: [{ auth_index: "fixture-account", provider: "codex", name: "Fixture Codex", quota: { signals: {
        "X-Codex-Primary-Used-Percent": "25", "X-Codex-Primary-Window-Minutes": "300",
      } } }] }));
    } else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const settingsPath = join(home, "hub.json");
  const systemService = createSystemService({ cliProxyHub: { settingsPath, timeoutMs: 1000, credentialStore: {
    load: async (k: string) => credentials.get(k) ?? null, loadStored: async (k: string) => credentials.get(k) ?? null,
    save: async (k: string, v: string) => { credentials.set(k, v); }, delete: async (k: string) => { credentials.delete(k); },
  } } });
  const root = createRoot(doc.getElementById("root")!);
  const render = async (limits: boolean) => act(async () => {
    root.render(<OrvletIntlProvider><ServiceProvider services={{ systemService } as IServiceAccessor}>
      {limits ? <CliProxyHubLimitsSection /> : <CliProxyHubSettings />}
    </ServiceProvider></OrvletIntlProvider>); await pause();
  });
  try {
    await render(false);
    await until(() => doc.querySelector<HTMLInputElement>('[data-testid="settings-cliproxy-hub-url"]')?.disabled === false);
    assert.equal(requests.length, 0);
    await click("settings-cliproxy-hub-enabled");
    await type("settings-cliproxy-hub-url", url);
    await type("settings-cliproxy-hub-key", key);
    await click("settings-cliproxy-hub-save");
    await until(() => !doc.querySelector<HTMLButtonElement>('[data-testid="settings-cliproxy-hub-save"]')!.disabled);
    const saved = await systemService.getCliProxyHubSettings();
    assert.equal(saved.enabled, true); assert.equal(saved.hasManagementKey, true);
    assert.equal(credentials.get(cliproxyHubCredentialKey(url)), key);
    assert.equal((await readFile(settingsPath, "utf8")).includes(key), false);
    assert.equal(doc.body.textContent?.includes(key), false);
    assert.equal(requests.length, 0, "Save never queries hub or provider");
    await render(true);
    await until(() => !!doc.querySelector('[data-testid="cliproxy-hub-limits-refresh"]'));
    assert.equal(requests.length, 0, "opening Limits never queries the hub");
    await click("cliproxy-hub-limits-refresh");
    await until(() => !!doc.querySelector('[data-testid="cliproxy-hub-limits-accounts"]'));
    assert.match(doc.body.textContent!, /Fixture Codex/); assert.match(doc.body.textContent!, /75% left/);
    assert.deepEqual(requests, [{ method: "GET", path: "/v8/management/credentials", authorized: true }]);
    fail = true;
    await click("cliproxy-hub-limits-refresh");
    await until(() => !!doc.querySelector('[data-testid="cliproxy-hub-limits-problem"]'));
    assert.match(doc.body.textContent!, /75% left/);
    assert.equal(doc.querySelectorAll('input,select,textarea').length, 0, "reported windows are read-only");
    assert.equal([...doc.querySelectorAll('button')].some((b) => /redeem|reset credit/i.test(b.textContent!)), false);
    await render(false);
    // The remounted settings read the saved view first; Remove is disabled until that read settles.
    await until(() => doc.querySelector<HTMLButtonElement>('[data-testid="settings-cliproxy-hub-remove"]')?.disabled === false);
    await click("settings-cliproxy-hub-remove");
    await until(() => doc.body.textContent?.includes("Removed the hub and its saved management key.") === true);
    assert.equal(credentials.size, 0);
    assert.equal((await systemService.getCliProxyHubSettings()).enabled, false);
    assert.equal(requests.every((r) => r.method === "GET"), true);
  } finally {
    await act(async () => root.unmount());
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
});
