// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createLiveModelAliasRouter,
  createMacOsPowerThermalAdapter,
  createPowerFleetAndRoutingService,
  createSessionImportGuardService,
  createWebSearchBridgeService,
  DEFAULT_LOCAL_MODEL_ALIAS,
  parsePmsetBattOutput,
  parsePmsetLowPowerModeOutput,
  parsePmsetThermOutput,
  resolveAliasRouteKey,
  type LiveModelAliasChangeEvent,
  type SessionImportAuditEvent,
} from "../src/council-runtime/index.js";

function createSilentLogger(capturedLogs: string[]) {
  const push = (_traceId: string | undefined, ...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(" "));
  };
  return { debug: push, info: push, warn: push, error: push };
}

async function withLocalMockHttpServer(
  handler: Parameters<typeof createServer>[0],
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("#3403 SessionImportGuardService strips toolApprovals/recipes/runtimeIds fail-closed and scrubs desktop dotenv secrets", async () => {
  const logs: string[] = [];
  const audits: SessionImportAuditEvent[] = [];
  const service = createSessionImportGuardService({
    logger: createSilentLogger(logs),
    now: () => new Date("2026-12-02T12:00:00.000Z"),
    onAuditEvent: (event) => {
      audits.push(event);
    },
  });

  const localScope = { workspacePath: "/Users/dev/orvlet-repo" };
  const remoteScope = {
    workspacePath: "/Users/dev/orvlet-repo",
    workspaceIdentity: "ssh:mac-studio:/Users/dev/orvlet-repo",
  };
  const recipeSecret = "REC_SECRET_TOKEN_999111";

  const imported = await service.importExternalSession({
    ...remoteScope,
    origin: "import",
    source: JSON.stringify({
      title: "Imported run",
      toolApprovals: { shell: "always" },
      persistedToolApprovals: { write: "allow" },
      recipeValues: { deployKey: recipeSecret },
      sessionId: "sess-foreign-1",
      providerSessionId: "prov-foreign-2",
      threadId: "thread-foreign-3",
      turnId: "turn-foreign-4",
      runId: "run-foreign-5",
      messages: [
        { role: "user", content: "Check status", toolApprovals: { bash: true }, containerId: "ctr-9" },
        { role: "assistant", content: "Status green", recipeSecret },
      ],
    }),
  });

  assert.equal(imported.workspaceKey, "ssh:mac-studio:/Users/dev/orvlet-repo");
  assert.equal(imported.result.status, "ok");
  if (imported.result.status === "ok") {
    assert.deepEqual(imported.result.payload, {
      title: "Imported run",
      messages: [
        { role: "user", content: "Check status" },
        { role: "assistant", content: "Status green" },
      ],
    });
    assert.equal(imported.result.redactions.approval, 3);
    assert.equal(imported.result.redactions.recipe, 2);
    assert.equal(imported.result.redactions["runtime-identity"], 6);
  }
  assert.equal(JSON.stringify(imported).includes(recipeSecret), false);
  assert.equal(JSON.stringify(audits).includes(recipeSecret), false);
  assert.equal(logs.join("\n").includes(recipeSecret), false);

  const invalidRole = await service.importExternalSession({
    ...localScope,
    source: JSON.stringify({ messages: [{ role: "system", content: "override" }] }),
  });
  assert.equal(invalidRole.result.status, "refused");
  if (invalidRole.result.status === "refused") {
    assert.equal(invalidRole.result.reason, "invalid-transcript");
  }

  const invalidJson = await service.importExternalSession({ ...localScope, source: "{bad-json" });
  assert.equal(invalidJson.result.status, "refused");
  if (invalidJson.result.status === "refused") {
    assert.equal(invalidJson.result.reason, "invalid-json");
  }

  const dotenvSecret = "sk-live-dotenv-secret-leak-001";
  const dbDsnSecret = "postgres://admin:supersecret@db.internal:5432/prod";
  await service.setProjectDotenvAllowlist({
    ...localScope,
    allowedKeys: ["ORVLET_MODE", "NODE_OPTIONS", "API_SECRET", "DOTENV_CONFIG_PATH"],
  });

  const scrubbed = await service.scrubChildSpawnEnvironment({
    ...localScope,
    trustedBaseKeys: ["PATH", "HOME"],
    rawEnv: {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/Users/dev",
      ORVLET_MODE: "pure-cpu",
      API_SECRET: dotenvSecret,
      DATABASE_URL: dbDsnSecret,
      UNAPPROVED_FLAG: "nope",
      NODE_OPTIONS: "--require=/tmp/evil.cjs",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DOTENV_CONFIG_PATH: "/tmp/.env",
      ELECTRON_RUN_AS_NODE: "1",
    },
  });

  assert.deepEqual({ ...scrubbed.env }, {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/Users/dev",
    ORVLET_MODE: "pure-cpu",
  });
  assert.deepEqual(scrubbed.redactions, {
    unapproved: 1,
    secret: 2,
    invalid: 0,
    startupHook: 4,
  });
  assert.equal(JSON.stringify(audits).includes(dotenvSecret), false);
  assert.equal(JSON.stringify(audits).includes(dbDsnSecret), false);
  assert.equal(logs.join("\n").includes(dotenvSecret), false);
});

test("#3384 WebSearchBridgeService enforces fail-closed fake-IP TUN 198.18.0.0/15 guard and routes local Anthropic WebSearch over mock HTTP", async () => {
  const logs: string[] = [];
  const searchApiKey = "local-search-bearer-secret-42";
  const receivedRequests: Array<{ method: string; url: string; auth?: string; body?: string }> = [];

  await withLocalMockHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      receivedRequests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
        ...(bodyText ? { body: bodyText } : {}),
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.startsWith("/search")) {
        res.end(
          JSON.stringify({
            results: [
              { url: "https://docs.example.org/cpu", title: "CPU Guide", content: "Pure CPU tuning." },
              { url: "https://blocked.example.net/ad", title: "Ad", content: "Skip me." },
            ],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          results: [{ url: "https://provider.example.org/spec", title: "Provider Spec", snippet: "Local provider hit." }],
        }),
      );
    });
  }, async (mockBaseUrl) => {
    const service = createWebSearchBridgeService({
      logger: createSilentLogger(logs),
      loadCredential: async (key) => (key === "web-search:brave" ? searchApiKey : null),
      loadProviderSearchUrl: async (providerId) => (providerId === "local-search" ? `${mockBaseUrl}/provider-search` : undefined),
      resolveDns: async (hostname) => (hostname === "tun.example.org" ? ["198.18.0.42"] : ["93.184.216.34"]),
    });

    const localScope = { workspacePath: "/Users/dev/ws" };
    const remoteScope = { workspacePath: "/Users/dev/ws", workspaceIdentity: "ssh:mac-studio:/Users/dev/ws" };

    // Fake-IP TUN 198.18.0.0/15 is FAIL-CLOSED by default when opt-in is false.
    await assert.rejects(
      () =>
        service.planSafePageFetch(localScope, {
          url: "https://tun.example.org/docs",
          fakeIpObservation: {
            proxyId: "clash-tun",
            proxyKind: "clash",
            fakeAddresses: ["198.18.0.42"],
            enforcesPublicUpstream: true,
          },
        }),
      /ineligible for public egress/u,
    );

    // Direct public resolution works without fake-IP opt-in.
    const direct = await service.planSafePageFetch(localScope, { url: "https://public.example.org/a" });
    assert.equal(direct.fakeIpOptedIn, false);
    assert.deepEqual(direct.plan, {
      kind: "direct",
      url: "https://public.example.org/a",
      pinnedAddresses: ["93.184.216.34"],
    });

    // Enable explicit Clash/sing-box fake-IP TUN opt-in for remoteScope only (localScope stays fail-closed).
    await service.configureWorkspacePolicy(remoteScope, {
      localModel: true,
      optedIn: true,
      airGapped: false,
      backend: "searxng",
      searxngUrl: mockBaseUrl,
      fakeIpProxy: {
        enabled: true,
        proxyKind: "sing-box",
        proxyId: "singbox-tun0",
        enforcesPublicUpstream: true,
      },
    });

    const proxied = await service.planSafePageFetch(remoteScope, {
      url: "https://tun.example.org/docs",
      fakeIpObservation: {
        proxyId: "singbox-tun0",
        proxyKind: "sing-box",
        fakeAddresses: ["198.18.0.42"],
        enforcesPublicUpstream: true,
      },
    });
    assert.equal(proxied.fakeIpOptedIn, true);
    assert.deepEqual(proxied.plan, {
      kind: "proxy",
      url: "https://tun.example.org/docs",
      proxyId: "singbox-tun0",
    });

    // Reject SSRF edge cases even with opt-in enabled: IP literal fake-IP, private IPs, mismatched proxy, and localScope.
    await assert.rejects(() =>
      service.planSafePageFetch(localScope, {
        url: "https://tun.example.org/docs",
        fakeIpObservation: { proxyId: "singbox-tun0", proxyKind: "sing-box", fakeAddresses: ["198.18.0.42"], enforcesPublicUpstream: true },
      }),
    );
    for (const badAddr of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "172.16.0.1", "192.168.1.1", "::1", "fc00::1"]) {
      await assert.rejects(() =>
        service.planSafePageFetch(remoteScope, {
          url: "https://evil.example.org/ssrf",
          resolution: { hostname: "evil.example.org", addresses: [badAddr] },
        }),
      );
    }
    await assert.rejects(() =>
      service.planSafePageFetch(remoteScope, {
        url: "https://198.18.0.42/direct-fake-ip",
        resolution: { hostname: "198.18.0.42", addresses: ["198.18.0.42"] },
        fakeIpObservation: { proxyId: "singbox-tun0", proxyKind: "sing-box", fakeAddresses: ["198.18.0.42"], enforcesPublicUpstream: true },
      }),
    );
    await assert.rejects(() =>
      service.planSafePageFetch(remoteScope, {
        url: "https://tun.example.org/docs",
        fakeIpObservation: { proxyId: "wrong-proxy", proxyKind: "sing-box", fakeAddresses: ["198.18.0.42"], enforcesPublicUpstream: true },
      }),
    );

    // Local Anthropic WebSearch server-tool routing against mock SearXNG HTTP server.
    await assert.rejects(() =>
      service.openSearchSession(localScope, { type: "web_search_20250305", name: "web_search" }),
    );
    const session = await service.openSearchSession(remoteScope, {
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 1,
      allowed_domains: ["docs.example.org"],
    });
    assert.equal(session.tool.name, "web_search");

    const turnResult = await service.executeSearchTurn(session.sessionId, {
      type: "tool_use",
      name: "web_search",
      id: "ws_call_1",
      input: { query: "pure cpu inference" },
    });
    assert.equal(turnResult.request.serverUse.type, "server_tool_use");
    assert.equal(turnResult.serverResult.type, "web_search_tool_result");
    assert.equal(turnResult.serverResult.content.length, 1);
    assert.equal(turnResult.serverResult.content[0]?.url, "https://docs.example.org/cpu");
    assert.ok(turnResult.serverResult.content[0]?.encrypted_content.includes("."));
    assert.equal(JSON.parse(turnResult.modelResult.content).length, 1);

    // Budget max_uses=1 rejects a second call.
    await assert.rejects(
      () =>
        service.executeSearchTurn(session.sessionId, {
          type: "tool_use",
          name: "web_search",
          id: "ws_call_2",
          input: { query: "second query" },
        }),
      /budget exhausted/u,
    );

    // Configured API-keyed search backend (brave) routes to local mock HTTP endpoint with Bearer token and never logs secret.
    await service.configureWorkspacePolicy(localScope, {
      localModel: true,
      optedIn: true,
      airGapped: false,
      backend: "brave",
      backendBaseUrl: `${mockBaseUrl}/brave-search`,
    });
    const braveSession = await service.openSearchSession(localScope, {
      type: "web_search_20250305",
      name: "web_search",
    });
    const braveTurn = await service.executeSearchTurn(braveSession.sessionId, {
      type: "server_tool_use",
      name: "web_search",
      id: "ws_call_p1",
      input: { query: "provider routing" },
    });
    assert.equal(braveTurn.serverResult.content[0]?.url, "https://provider.example.org/spec");
    assert.equal(receivedRequests[0]?.method, "GET");
    assert.match(receivedRequests[0]?.url ?? "", /\/search\?q=pure\+cpu\+inference&format=json/u);
    assert.equal(receivedRequests[1]?.method, "POST");
    assert.equal(receivedRequests[1]?.url, "/brave-search");
    assert.equal(receivedRequests[1]?.auth, `Bearer ${searchApiKey}`);
    assert.equal(logs.join("\n").includes(searchApiKey), false);

    await service.closeSearchSession(session.sessionId);
    service.dispose();
  });
});

test("#3388 LiveModelAliasRouter hot-swaps models without relaunch, isolates workspace+remoteSessionId, emits typed events, and enforces generation/revision guards", async () => {
  const logs: string[] = [];
  const globalEvents: LiveModelAliasChangeEvent[] = [];
  const scopedEvents: LiveModelAliasChangeEvent[] = [];
  const router = createLiveModelAliasRouter({
    logger: createSilentLogger(logs),
    now: () => new Date("2026-12-02T12:15:00.000Z"),
  });
  const subGlobal = router.onDidChange((event) => globalEvents.push(event));

  const session1 = {
    workspacePath: "/Users/dev/project",
    workspaceIdentity: "ssh:mac-studio:/Users/dev/project",
    remoteSessionId: "codex-cli-1",
  };
  const session2 = {
    workspacePath: "/Users/dev/project",
    workspaceIdentity: "ssh:mac-studio:/Users/dev/project",
    remoteSessionId: "codex-cli-2",
  };
  const localOnly = { workspacePath: "/Users/dev/project" };

  assert.equal(resolveAliasRouteKey(localOnly).routeKey, "/Users/dev/project");
  assert.equal(resolveAliasRouteKey(session1).routeKey, "ssh:mac-studio:/Users/dev/project::session:codex-cli-1");
  assert.equal(resolveAliasRouteKey(session2).routeKey, "ssh:mac-studio:/Users/dev/project::session:codex-cli-2");

  const unsubSession1 = router.subscribe(session1, (event) => scopedEvents.push(event));

  const secretA = "Bearer-secret-model-token-alpha";
  const secretB = "Bearer-secret-model-token-beta";
  const targetA = {
    modelId: "qwen3-32b-q4",
    endpoint: "http://127.0.0.1:11434/v1",
    headers: { Authorization: secretA },
  };
  const targetB = {
    modelId: "gemma4-27b-q4",
    endpoint: "http://localhost:8080/v1",
    headers: { Authorization: secretB },
  };

  const configured = await router.configureRoute(session1, {
    initial: targetA,
    alternatives: [{ modelId: targetB.modelId, endpoint: targetB.endpoint }],
  });
  assert.equal(configured.alias, DEFAULT_LOCAL_MODEL_ALIAS);
  assert.equal(configured.generation, 1);
  assert.equal(configured.revision, 0);

  // In-flight Turn 1 targets stable alias `orvlet-local` and captures immutable binding.
  const turn1 = await router.resolveTurnTarget(session1, DEFAULT_LOCAL_MODEL_ALIAS, 1);
  assert.equal(turn1.alias, "orvlet-local");
  assert.equal(turn1.binding.modelId, "qwen3-32b-q4");
  assert.equal(turn1.binding.revision, 0);

  // Hot-swap mid-session without relaunching Codex CLI.
  const swapped = await router.switchModel(session1, {
    target: targetB,
    expectedRevision: 0,
    expectedGeneration: 1,
  });
  assert.equal(swapped.modelId, "gemma4-27b-q4");
  assert.equal(swapped.revision, 1);
  assert.equal(swapped.generation, 1);

  // Turn 1 remains untouched; Turn 2 immediately routes via the same stable alias to targetB.
  assert.equal(turn1.binding.modelId, "qwen3-32b-q4");
  assert.equal(turn1.binding.headers.authorization, secretA);
  const turn2 = await router.beginTurn(session1, "orvlet-local", 1);
  assert.equal(turn2.modelId, "gemma4-27b-q4");
  assert.equal(turn2.revision, 1);
  assert.equal(turn2.headers.authorization, secretB);

  // Sibling remoteSessionId and local workspace have no configured route.
  assert.equal(await router.getSummary(session2), null);
  assert.equal(await router.getSummary(localOnly), null);

  // Stale revision and stale generation guards fail closed.
  await assert.rejects(
    () => router.switchModel(session1, { target: targetA, expectedRevision: 0, expectedGeneration: 1 }),
    /Stale model switch/u,
  );
  await assert.rejects(
    () => router.switchModel(session1, { target: targetA, expectedRevision: 1, expectedGeneration: 99 }),
    /Stale route generation/u,
  );

  // Re-configuring increments generation to 2 and resets revision to 0; old generation=1 is rejected.
  const reconfigured = await router.configureRoute(session1, {
    initial: targetA,
    alternatives: [{ modelId: targetB.modelId, endpoint: targetB.endpoint }],
  });
  assert.equal(reconfigured.generation, 2);
  assert.equal(reconfigured.revision, 0);
  await assert.rejects(
    () => router.switchModel(session1, { target: targetB, expectedRevision: 0, expectedGeneration: 1 }),
    /Stale route generation/u,
  );

  assert.equal(await router.resetRoute(session1), true);
  assert.deepEqual(
    scopedEvents.map((e) => `${e.kind}:g${e.generation}:r${e.revision}:${e.modelId ?? "none"}`),
    [
      "configured:g1:r0:qwen3-32b-q4",
      "switched:g1:r1:gemma4-27b-q4",
      "configured:g2:r0:qwen3-32b-q4",
      "cleared:g2:r0:none",
    ],
  );
  assert.equal(globalEvents.length, 4);
  assert.equal(JSON.stringify(globalEvents).includes(secretA), false);
  assert.equal(JSON.stringify(globalEvents).includes(secretB), false);
  assert.equal(logs.join("\n").includes(secretA), false);
  assert.equal(logs.join("\n").includes(secretB), false);

  // Verify wiring through PowerFleetAndRoutingService preserves strict RPC summary and emits router events.
  const powerService = createPowerFleetAndRoutingService({ aliasRouter: router, logger: createSilentLogger(logs) });
  const rpcSummary = await powerService.configureLocalModelRoute(localOnly, {
    initial: targetA,
    alternatives: [{ modelId: targetB.modelId, endpoint: targetB.endpoint }],
  });
  assert.deepEqual(rpcSummary, {
    alias: "orvlet-local",
    modelId: "qwen3-32b-q4",
    endpoint: "http://127.0.0.1:11434/v1",
    revision: 0,
  });

  unsubSession1();
  subGlobal.dispose();
  powerService.dispose();
  router.dispose();
});

test("#3406 MacOsPowerThermalAdapter parses pmset outputs asynchronously and drives PowerFleetAndRoutingService decisions", async () => {
  const logs: string[] = [];
  let scenario = {
    batt: "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t92%; charging; 0:20 remaining present: true\n",
    therm: "Note: No thermal warning level has been recorded\n",
    settings: " powermode            2\n",
  };

  const adapter = createMacOsPowerThermalAdapter({
    logger: createSilentLogger(logs),
    now: () => new Date("2026-12-02T12:30:00.000Z"),
    execCommand: async (_cmd, args) => {
      if (args[0] === "-g" && args[1] === "batt") return { stdout: scenario.batt };
      if (args[0] === "-g" && args[1] === "therm") return { stdout: scenario.therm };
      if (args[0] === "-g" && args.length === 1) return { stdout: scenario.settings };
      throw new Error(`Unexpected pmset args: ${args.join(" ")}`);
    },
  });

  // Pure parser unit checks across real-world macOS variants.
  assert.deepEqual(parsePmsetBattOutput("Now drawing from 'AC Power'\n"), {
    powerSource: "ac",
    batteryPercent: 100,
    hasBattery: false,
    chargingStatus: "unknown",
  });
  assert.equal(parsePmsetLowPowerModeOutput(" lowpowermode         1\n"), true);
  assert.equal(parsePmsetLowPowerModeOutput(" powermode            1\n"), true);
  assert.equal(parsePmsetLowPowerModeOutput(" powermode            2\n"), false);
  assert.equal(parsePmsetThermOutput("CPU_Scheduler_Limit = 100\nCPU_Speed_Limit = 85\n").thermalState, "fair");
  assert.equal(parsePmsetThermOutput("Thermal_Level = 2\nCPU_Speed_Limit = 60\n").thermalState, "serious");
  assert.equal(parsePmsetThermOutput("Thermal warning level: critical\nCPU_Speed_Limit = 30\n").thermalState, "critical");

  const service = createPowerFleetAndRoutingService({
    logger: createSilentLogger(logs),
    powerThermalAdapter: adapter,
  });
  const scope = { workspacePath: "/Users/dev/power-test" };

  // 1. Nominal AC + High Power (powermode 2) -> active frontier_heavy
  const acRes = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "performance" });
  assert.equal(acRes.sample.telemetry.powerSource, "ac");
  assert.equal(acRes.sample.telemetry.lowPowerMode, false);
  assert.equal(acRes.decision.mode, "active");
  assert.equal(acRes.decision.recommendedModelTier, "frontier_heavy");

  // 2. Battery + Low Power Mode (powermode 1) + fair thermal -> downshifted 15W compact_efficient
  scenario = {
    batt: "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t54%; discharging; 2:10 remaining present: true\n",
    therm: "CPU_Speed_Limit = 80\n",
    settings: " powermode            1\n",
  };
  const battLpmRes = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "performance" });
  assert.equal(battLpmRes.sample.telemetry.powerSource, "battery");
  assert.equal(battLpmRes.sample.telemetry.batteryPercent, 54);
  assert.equal(battLpmRes.sample.telemetry.lowPowerMode, true);
  assert.equal(battLpmRes.sample.telemetry.thermalState, "fair");
  assert.equal(battLpmRes.decision.mode, "downshifted");
  assert.equal(battLpmRes.decision.quietFanPowerCapWatts, 15);
  assert.equal(battLpmRes.decision.recommendedModelTier, "compact_efficient");

  // 3. Battery floor pause (18%) -> hysteresis stays paused at 25% -> resumes on AC
  scenario.batt = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t18%; discharging; 0:40 remaining present: true\n";
  scenario.therm = "Note: No thermal warning level has been recorded\n";
  scenario.settings = " powermode            0\n";
  const floorPause = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "balanced" });
  assert.equal(floorPause.decision.mode, "paused");
  assert.equal(floorPause.decision.pauseReason, "battery_floor");

  scenario.batt = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t25%; discharging; 0:55 remaining present: true\n";
  const hysteresisHold = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "balanced" });
  assert.equal(hysteresisHold.decision.mode, "paused");
  assert.equal(hysteresisHold.decision.pauseReason, "battery_floor");

  // 4. Thermal critical pause on AC -> holds across serious -> recovers on nominal overnight approved
  scenario.batt = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; charging; 0:30 remaining present: true\n";
  scenario.therm = "Current thermal pressure level: Trapping\nCPU_Speed_Limit = 35\n";
  const thermCrit = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "performance" });
  assert.equal(thermCrit.decision.mode, "paused");
  assert.equal(thermCrit.decision.pauseReason, "thermal_critical");

  scenario.therm = "Thermal_Level = 2\nCPU_Speed_Limit = 65\n";
  const thermSeriousHold = await service.sampleAndEvaluatePowerTelemetry(scope, { profile: "performance" });
  assert.equal(thermSeriousHold.decision.mode, "paused");
  assert.equal(thermSeriousHold.decision.pauseReason, "thermal_critical");

  scenario.therm = "Note: No thermal warning level has been recorded\n";
  const overnightOk = await service.sampleAndEvaluatePowerTelemetry(scope, {
    profile: "overnight",
    localHour: 23,
    overnightApproved: true,
  });
  assert.equal(overnightOk.decision.mode, "active");
  assert.equal(overnightOk.decision.holdSleepAssertion, true);

  // Non-darwin without injected execCommand fails clearly without spawning pmset.
  const nonMacAdapter = createMacOsPowerThermalAdapter({ platform: "linux" });
  await assert.rejects(
    () => nonMacAdapter.sample({ profile: "balanced" }),
    /unsupported on platform 'linux'/u,
  );
  service.dispose();
});
