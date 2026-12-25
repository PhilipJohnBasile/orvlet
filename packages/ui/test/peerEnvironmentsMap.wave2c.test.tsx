import { testDom } from "./domGlobals.js";
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/peerEnvironmentsMap.wave2c.test.tsx
// Wave 2C UI tests: environmentsMapLogic, EnvironmentsMap, EnvironmentInspectorDrawer read-only
// threads + explicit Connect action, LinkSeveralEnvironmentsDialog batch partial-failure retry +
// transitive brokering, and PeerEnvironmentsSubsection Map/List toggle.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type {
  ClientTransitivePairingRequest,
  ClientTransitivePairingResult,
  PeerEnvironmentView,
  PeerEnvironmentsAction,
  PeerEnvironmentsState,
  PeerReadOnlyThreadSummary,
  PeerTransitiveEdge,
  RemoteThreadsReadOnlyResult,
} from "@orvlet/shared/peer-environments";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PeerEnvironmentsSubsection } from "../src/settings/PeerEnvironmentsSubsection.js";
import { EnvironmentsMap } from "../src/settings/peer-map/EnvironmentsMap.js";
import { LinkSeveralEnvironmentsDialog } from "../src/settings/peer-map/LinkSeveralEnvironmentsDialog.js";
import {
  fitTopologyView,
  layoutTopologyGraph,
  zoomTopologyView,
} from "../src/settings/peer-map/environmentsMapLayout.js";
import {
  buildTopologyGraph,
  formatExpiryCountdown,
  searchTopologyNodes,
  TOPOLOGY_LOCAL_NODE_ID,
  topologyEnvironmentNodeId,
  topologyNeighborhood,
  topologySummary,
  topologyTransitiveNodeId,
} from "../src/settings/peer-map/environmentsMapLogic.js";

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60_000;

function makeEnv(overrides: Partial<PeerEnvironmentView> & { id: string; name: string }): PeerEnvironmentView {
  return {
    hostName: overrides.name,
    fingerprint: overrides.id.padEnd(64, "a").slice(0, 64).replace(/[^0-9a-f]/gu, "a"),
    pairedAt: NOW - 2 * DAY,
    routes: [
      {
        id: `r-${overrides.id}`,
        kind: "lan",
        host: "192.168.1.20",
        port: 47831,
        source: "manual",
        inUse: overrides.connected !== false,
      },
    ],
    activeRouteId: overrides.connected !== false ? `r-${overrides.id}` : null,
    connected: true,
    error: null,
    link: {
      access: "full",
      state: "active",
      createdAt: NOW - 2 * DAY,
      expiresAt: NOW + 28 * DAY,
    },
    placement: "normal",
    sourceControl: "off",
    ...overrides,
  };
}

function makeState(environments: PeerEnvironmentView[], linksEnabled = true): PeerEnvironmentsState {
  return {
    environments,
    linksEnabled,
    autoBalance: false,
    localPlacement: "normal",
    sharesSourceControl: "off",
    groupLabels: {},
    lastCheckAt: NOW,
  };
}

test("environmentsMapLogic: builds deduplicated 3-column graph, layout, search, neighborhood, zoom, and summary", () => {
  const studio = makeEnv({ id: "studio", name: "Studio Mac", fingerprint: "11".repeat(32) });
  const mini = makeEnv({
    id: "mini",
    name: "Mac mini",
    fingerprint: "22".repeat(32),
    connected: false,
    link: { access: "limited", state: "active", createdAt: NOW - 26 * DAY, expiresAt: NOW + 4 * DAY },
  });
  const transitiveEdges: PeerTransitiveEdge[] = [
    {
      viaEnvironmentId: "studio",
      viaEnvironmentName: "Studio Mac",
      viaLinkAccess: "full",
      viaConnected: true,
      target: {
        id: "t-mini",
        name: "Mac mini (via Studio)",
        hostName: "Mac mini",
        fingerprint: "22".repeat(32), // Matches direct `mini` → must deduplicate to Column 1!
        addresses: ["100.64.0.22:47831"],
        connected: true,
        link: { access: "limited", state: "active", expiresAt: NOW + 10 * DAY },
      },
    },
    {
      viaEnvironmentId: "studio",
      viaEnvironmentName: "Studio Mac",
      viaLinkAccess: "full",
      viaConnected: true,
      target: {
        id: "t-gpu",
        name: "GPU Box",
        hostName: "gpu-box",
        fingerprint: "33".repeat(32), // Transitive-only → Column 2!
        addresses: ["100.64.0.33:47831"],
        connected: true,
        link: { access: "full", state: "active", expiresAt: NOW + 20 * DAY },
      },
    },
  ];

  const graph = buildTopologyGraph({
    localName: "This Mac",
    linksEnabled: true,
    environments: [studio, mini],
    transitiveEdges,
    now: NOW,
  });

  // 1 local + 2 direct + 1 transitive-only (mini was deduplicated by fingerprint!)
  assert.equal(graph.nodes.length, 4);
  const gpuNode = graph.nodes.find((node) => node.id === topologyTransitiveNodeId("33".repeat(32)));
  assert.ok(gpuNode && gpuNode.kind === "transitive");
  assert.equal(gpuNode.brokerEnvironmentId, "studio");

  const layout = layoutTopologyGraph(graph);
  assert.equal(layout.nodes.size, 4);
  assert.equal(layout.edges.size, 4);
  assert.ok(layout.width > 500 && layout.height > 100);
  const localRect = layout.nodes.get(TOPOLOGY_LOCAL_NODE_ID)!;
  const studioRect = layout.nodes.get(topologyEnvironmentNodeId("studio"))!;
  const gpuRect = layout.nodes.get(gpuNode.id)!;
  assert.ok(localRect.x < studioRect.x && studioRect.x < gpuRect.x, "strict 3-column progression");

  assert.deepEqual(searchTopologyNodes(graph, "gpu"), [gpuNode.id]);
  const hood = topologyNeighborhood(graph, topologyEnvironmentNodeId("studio"));
  assert.ok(hood.nodes.has(TOPOLOGY_LOCAL_NODE_ID) && hood.nodes.has(gpuNode.id));

  const summary = topologySummary(graph);
  assert.deepEqual(summary, {
    totalMachines: 2,
    connectedMachines: 1,
    activeLinks: 2,
    attentionLinks: 1,
    transitiveMachines: 1,
  });

  const fitted = fitTopologyView(layout, { width: 720, height: 280 });
  const zoomed = zoomTopologyView(fitted, 1.2, { x: 360, y: 140 });
  assert.ok(zoomed.scale > fitted.scale);
  assert.equal(formatExpiryCountdown(NOW + 5 * DAY, NOW), "5d left");
  assert.equal(formatExpiryCountdown(NOW - 10, NOW), "Expired");
});

test("EnvironmentsMap + EnvironmentInspectorDrawer: click-to-inspect loads read-only threads, Connect fires explicitly, Renew/Revoke dispatch actions", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const studio = makeEnv({ id: "studio", name: "Studio Mac", fingerprint: "11".repeat(32) });
  const state = makeState([studio]);
  const actions: PeerEnvironmentsAction[] = [];
  const connectedThreads: Array<{ envId: string; threadId: string; workspaceIdentity: string }> = [];
  let readOnlyCalls = 0;

  const listRemoteThreadsReadOnly = async (environmentId: string): Promise<RemoteThreadsReadOnlyResult> => {
    readOnlyCalls += 1;
    return {
      environmentId,
      environmentName: "Studio Mac",
      readOnly: true,
      connected: true,
      truncated: false,
      threads: [
        {
          threadId: "thr-1",
          title: "Audit auth store",
          workspaceIdentity: `peer:${environmentId}:/Users/dev/orvlet`,
          remote: false,
          status: "running",
          updatedAt: NOW - 60_000,
        },
        {
          threadId: "thr-2",
          title: "SSH hotfix",
          workspaceIdentity: `peer:${environmentId}:remote:ssh:prod:22:dev:/Users/dev/orvlet`,
          remote: true,
          status: "done",
          updatedAt: NOW - 120_000,
        },
      ],
    };
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(EnvironmentsMap, {
          state,
          transitiveEdges: [],
          busy: false,
          now: NOW,
          act: (action) => actions.push(action),
          listRemoteThreadsReadOnly,
          onConnectThread: (env, thread: PeerReadOnlyThreadSummary) =>
            connectedThreads.push({ envId: env.id, threadId: thread.threadId, workspaceIdentity: thread.workspaceIdentity }),
          onOpenLinkSeveral: () => {},
        }),
      );
    });

    assert.equal(readOnlyCalls, 0, "does not fetch threads before inspecting a peer");
    const nodeButton = container.querySelector<HTMLButtonElement>('[data-testid="peer-map-node-env:studio"]');
    assert.ok(nodeButton);
    await act(async () => {
      nodeButton.click();
    });

    assert.equal(readOnlyCalls, 1, "clicking node opens inspector and reads threads read-only");
    assert.equal(connectedThreads.length, 0, "browsing never mounts a write session automatically");
    assert.match(container.textContent ?? "", /Audit auth store/u);
    assert.match(container.querySelector('[data-testid="peer-thread-workspace-thr-1"]')?.textContent ?? "", /peer:studio:\/Users\/dev\/orvlet/u);
    assert.match(container.querySelector('[data-testid="peer-thread-workspace-thr-2"]')?.textContent ?? "", /peer:studio:remote:ssh:prod:22:dev:\/Users\/dev\/orvlet/u);

    // Explicit one-click Connect action.
    const connectBtn = container.querySelector<HTMLButtonElement>('[data-testid="peer-thread-connect-thr-1"]');
    assert.ok(connectBtn);
    await act(async () => {
      connectBtn.click();
    });
    assert.deepEqual(connectedThreads, [
      { envId: "studio", threadId: "thr-1", workspaceIdentity: "peer:studio:/Users/dev/orvlet" },
    ]);

    // Renew and Revoke buttons dispatch expected actions.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="peer-map-renew-studio"]')?.click();
      container.querySelector<HTMLButtonElement>('[data-testid="peer-map-revoke-studio"]')?.click();
    });
    assert.deepEqual(actions, [
      { type: "renewLink", environmentId: "studio" },
      { type: "revokeLink", environmentId: "studio" },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("LinkSeveralEnvironmentsDialog: batch partial-failure retry + transitive brokered 3-minute code", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const studio = makeEnv({ id: "studio", name: "Studio Mac", fingerprint: "11".repeat(32) });
  const state = makeState([studio]);

  const attempts = new Map<string, number>();
  const brokerRequests: ClientTransitivePairingRequest[] = [];

  const onLinkPeer = async (action: Extract<PeerEnvironmentsAction, { type: "add" }>) => {
    const count = (attempts.get(action.name ?? "") ?? 0) + 1;
    attempts.set(action.name ?? "", count);
    if (action.name === "Flaky Mac" && count === 1) {
      throw new Error("Connection timed out.");
    }
  };

  const onBrokerTransitive = async (request: ClientTransitivePairingRequest): Promise<ClientTransitivePairingResult> => {
    brokerRequests.push(request);
    return {
      ok: true,
      viaEnvironmentId: request.viaEnvironmentId,
      viaName: "Studio Mac",
      code: "ABCD2345",
      expiresAt: NOW + 180_000,
      purpose: request.purpose,
      scopes: ["orchestration:read", "orchestration:operate"],
      linkCeiling: "limited",
      fingerprint: "11".repeat(32),
      addresses: [],
    };
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(LinkSeveralEnvironmentsDialog, {
          open: true,
          onOpenChange: () => {},
          state,
          initialCandidates: [
            { id: "m1", label: "Good Mac", address: "https://10.0.0.1:47831/#fp=" + "aa".repeat(32), code: "AAAA2222" },
            { id: "m2", label: "Flaky Mac", address: "https://10.0.0.2:47831/#fp=" + "bb".repeat(32), code: "BBBB3333" },
          ],
          onLinkPeer,
          onBrokerTransitive,
        }),
      );
    });

    const dialog = testDom.window.document.querySelector('[data-testid="link-several-dialog"]')!;
    assert.ok(dialog);
    const submit = dialog.querySelector<HTMLButtonElement>('[data-testid="batch-submit"]')!;
    await act(async () => {
      submit.click();
    });

    assert.equal(dialog.querySelector('[data-testid="batch-row-status-m1"]')?.textContent, "Linked");
    assert.equal(dialog.querySelector('[data-testid="batch-row-status-m2"]')?.textContent, "Failed");
    assert.match(dialog.querySelector('[data-testid="batch-row-error-m2"]')?.textContent ?? "", /timed out/u);
    assert.match(dialog.querySelector('[data-testid="batch-summary"]')?.textContent ?? "", /Linked 1 of 2/u);

    // Retry submits ONLY the failed machine (`Flaky Mac`), not `Good Mac`!
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-testid="batch-submit"]')!.click();
    });
    assert.equal(attempts.get("Good Mac"), 1, "already-linked machine is not retried");
    assert.equal(attempts.get("Flaky Mac"), 2, "failed machine is retried");
    assert.equal(dialog.querySelector('[data-testid="batch-row-status-m2"]')?.textContent, "Linked");

    // Switch to Transitive tab and mint a 3-minute code.
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-testid="link-several-mode-transitive"]')?.click();
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-testid="transitive-broker-submit"]')?.click();
    });
    assert.equal(brokerRequests.length, 1);
    assert.equal(brokerRequests[0]!.viaEnvironmentId, "studio");
    assert.equal(dialog.querySelector('[data-testid="transitive-broker-code"]')?.textContent, "ABCD-2345");
  } finally {
    await act(async () => root.unmount());
  }
});

test("PeerEnvironmentsSubsection: toggles cleanly between List and Topology map views", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const studio = makeEnv({ id: "studio", name: "Studio Mac", fingerprint: "11".repeat(32) });
  const state = makeState([studio]);

  const platform = {
    getPeerEnvironmentsState: async () => state,
    peerEnvironmentsAct: async () => state,
    peerEnvironmentsQuery: async (query: { type: string }) =>
      query.type === "delegations"
        ? { type: "delegations", records: [] }
        : query.type === "topologyLinks"
          ? { type: "topologyLinks", edges: [] }
          : { type: "placement", rows: [] },
    onPeerEnvironmentsStateChanged: () => () => {},
    listPeerPortForwards: async () => [],
    onPeerPortForwardsChanged: () => () => {},
    listRemoteThreadsReadOnly: async (environmentId: string) => ({
      environmentId,
      environmentName: "Studio Mac",
      readOnly: true as const,
      connected: true,
      threads: [],
      truncated: false,
    }),
  } as unknown as IPlatformService;

  try {
    await act(async () => {
      root.render(
        React.createElement(PlatformProvider, {
          platform,
          children: React.createElement(PeerEnvironmentsSubsection),
        }),
      );
    });

    assert.ok(container.querySelector('[data-testid="peer-environment-studio"]'), "starts in compact List view");
    assert.equal(container.querySelector('[data-testid="peer-environments-map"]'), null);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="peer-view-map"]')?.click();
    });
    assert.ok(container.querySelector('[data-testid="peer-environments-map"]'), "switches to Topology map");
    assert.equal(container.querySelector('[data-testid="peer-environment-studio"]'), null);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="peer-view-list"]')?.click();
    });
    assert.ok(container.querySelector('[data-testid="peer-environment-studio"]'), "switches back to List view");
  } finally {
    await act(async () => root.unmount());
  }
});
