// Row 3060 (specs/remote-mcp-oauth.md): Settings → Remote control → MCP endpoint copies the route
// in use plus /mcp, offers no URL without a route in use, and lists approved clients with Revoke.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/remoteMcpEndpoint.row3060.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { PeerEnvironmentView } from "@orvlet/shared/peer-environments";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { RemoteMcpEndpointSection } from "../src/settings/RemoteMcpEndpointSection.js";
import {
  remoteMcpEndpointEntries,
  remoteMcpUrlForRoute,
  remoteMcpUrlFromListenerUrl,
  type RemoteMcpClientsPort,
  type RemoteMcpClientView,
} from "../src/settings/remoteMcpEndpoint.js";

void testDom;

function environment(id: string, routes: Array<{ id: string; host: string; port: number; inUse: boolean }>, activeRouteId: string | null, connected = true): PeerEnvironmentView {
  return {
    id,
    name: `Env ${id}`,
    hostName: null,
    fingerprint: "ab",
    pairedAt: 1,
    routes: routes.map((route) => ({ ...route, kind: "lan", source: "manual" })),
    activeRouteId,
    connected,
    error: null,
    link: null,
  } as unknown as PeerEnvironmentView;
}

test("MCP URL is the route in use plus /mcp; nothing is guessed", () => {
  assert.equal(remoteMcpUrlForRoute({ host: "192.168.1.20", port: 47831 }), "https://192.168.1.20:47831/mcp");
  assert.equal(remoteMcpUrlForRoute({ host: "fd7a:115c:a1e0::1", port: 47831 }), "https://[fd7a:115c:a1e0::1]:47831/mcp");
  assert.equal(remoteMcpUrlFromListenerUrl("https://10.0.0.5:47831/"), "https://10.0.0.5:47831/mcp");
  assert.equal(remoteMcpUrlFromListenerUrl("http://10.0.0.5:47831/"), null);
  assert.equal(remoteMcpUrlFromListenerUrl(null), null);
  const entries = remoteMcpEndpointEntries({
    localName: "This Mac",
    listenerUrl: null,
    environments: [
      environment("a", [
        { id: "r1", host: "10.0.0.9", port: 47831, inUse: false },
        { id: "r2", host: "100.64.0.7", port: 47831, inUse: true },
      ], "r2"),
      environment("b", [{ id: "r1", host: "10.0.0.10", port: 47831, inUse: false }], null, false),
    ],
  });
  assert.deepEqual(entries.map((entry) => entry.url), [null, "https://100.64.0.7:47831/mcp", null]);
});

test("Copy writes exactly the URL; Revoke removes a client", async () => {
  const copied: string[] = [];
  const platform = { writeClipboardText: async (text: string) => void copied.push(text) } as unknown as IPlatformService;
  let clients: RemoteMcpClientView[] = [
    {
      grantId: "g1",
      clientName: "Claude Code",
      returnOrigin: "http://127.0.0.1:33418",
      redirectUri: "http://127.0.0.1:33418/callback",
      approvedBy: { kind: "pairingCode" },
      approvedAt: 1,
      expiresAt: 2,
      lastUsedAt: null,
    },
  ];
  const revoked: string[] = [];
  const port: RemoteMcpClientsPort = {
    listRemoteMcpClients: async () => clients,
    revokeRemoteMcpClient: async (grantId) => {
      revoked.push(grantId);
      clients = clients.filter((client) => client.grantId !== grantId);
      return clients;
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <RemoteMcpEndpointSection
            listenerUrl="https://10.0.0.5:47831/"
            environments={[environment("a", [{ id: "r1", host: "10.0.0.9", port: 47831, inUse: false }], null, false)]}
            port={port}
          />
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  assert.equal(host.querySelector('[data-testid="remote-mcp-url-local"]')?.textContent, "https://10.0.0.5:47831/mcp");
  const disabled = host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-copy-env:a"]');
  assert.equal(disabled?.disabled, true, "no route in use: nothing to copy");
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-copy-local"]')!.click();
  });
  assert.deepEqual(copied, ["https://10.0.0.5:47831/mcp"]);
  assert.match(host.textContent ?? "", /An app that calls itself “Claude Code”/u);
  assert.match(host.textContent ?? "", /Returns to http:\/\/127\.0\.0\.1:33418/u);
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-g1"]')!.click();
  });
  assert.deepEqual(revoked, ["g1"]);
  assert.ok(host.querySelector('[data-testid="remote-mcp-clients-empty"]'));
  act(() => root.unmount());
  host.remove();
});

test("Refresh discovers an outside approval without remounting and makes it revocable", async () => {
  let clients: RemoteMcpClientView[] = []; const revoked: string[] = [];
  const port: RemoteMcpClientsPort = { listRemoteMcpClients: async () => clients, revokeRemoteMcpClient: async (id) => { revoked.push(id); clients = []; return clients; } };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}><RemoteMcpEndpointSection listenerUrl="https://127.0.0.1:47831" environments={[]} port={port} /></PlatformProvider></OrvletIntlProvider>));
    assert.ok(host.querySelector('[data-testid="remote-mcp-clients-empty"]'));
    clients = [{ grantId: "outside", clientName: "New external client", returnOrigin: "https://client.example", redirectUri: "https://client.example/cb", approvedBy: { kind: "pairingCode" }, approvedAt: 1, expiresAt: 2, lastUsedAt: null }];
    const refresh = host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-refresh-clients"]');
    assert.ok(refresh, "a mounted Settings section has an explicit client refresh");
    await act(async () => { refresh.click(); });
    assert.ok((host.textContent ?? "").includes("New external client"));
    const revoke = host.querySelector<HTMLButtonElement>('[data-testid="remote-mcp-revoke-outside"]'); assert.ok(revoke);
    await act(async () => { revoke.click(); });
    assert.deepEqual(revoked, ["outside"]); assert.ok(host.querySelector('[data-testid="remote-mcp-clients-empty"]'));
  } finally { await act(async () => root.unmount()); host.remove(); }
});
