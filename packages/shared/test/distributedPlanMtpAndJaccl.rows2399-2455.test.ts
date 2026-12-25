// Pure-CPU tests for rows #2399 (JACCL distributed backend) and #2455 (Lightning MTP across Macs
// single-Mac enable rule + Thunderbolt Bridge link-local / Wi-Fi plan-preview warnings).
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeMlxRingPlanPreview,
  evaluateDistributedMtpPlan,
  isLinkLocalAddress,
  mlxRingGroupFileSchema,
  mlxRingGroupProblem,
  mlxRingLinkWarnings,
} from "../src/orvlet-engine-mlx-ring.js";
import {
  describeTensorParallelPlan,
  extractEndpointHost,
  tensorParallelConfigSchema,
  tensorParallelLinkWarnings,
  tensorParallelStateSchema,
} from "../src/tensor-parallel.js";

test("row 2455: single-Mac MTP enable rule applies cleanly across pipeline and tensor-split plan previews", () => {
  for (const topology of ["pipeline", "tensor-split"] as const) {
    const noHead = evaluateDistributedMtpPlan({ topology, hasMtpHead: false });
    assert.equal(noHead.singleMacWouldEnable, false);
    assert.equal(noHead.distributedEnabled, false);
    assert.equal(noHead.status, "off");
    assert.match(noHead.summary, /target-only decode/u);

    const incompatible = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      recommendedDepth: 3,
      hasIncompatibleLoadOptions: true,
    });
    assert.equal(incompatible.singleMacWouldEnable, false);
    assert.equal(incompatible.status, "off");
    assert.match(incompatible.summary, /incompatible load options/u);

    const autoDisabled = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      recommendedDepth: 3,
      autoEnable: false,
    });
    assert.equal(autoDisabled.singleMacWouldEnable, false);
    assert.equal(autoDisabled.status, "off");
    assert.match(autoDisabled.summary, /auto-activation is disabled/u);

    const invalidDepth = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      requestedDepth: 4,
    });
    assert.equal(invalidDepth.singleMacWouldEnable, false);
    assert.equal(invalidDepth.status, "off");
    assert.match(invalidDepth.summary, /1–3 range/u);

    // Without a distributed verifier, the single-Mac rule fails closed rather than silently dropping MTP.
    const refusedAuto = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      recommendedDepth: 3,
    });
    assert.equal(refusedAuto.singleMacWouldEnable, true);
    assert.equal(refusedAuto.singleMacDepth, 3);
    assert.equal(refusedAuto.distributedEnabled, false);
    assert.equal(refusedAuto.effectiveDepth, null);
    assert.equal(refusedAuto.status, "refused");
    assert.match(refusedAuto.summary, /refused fail-closed/u);

    // When the distributed stage supports MTP verification, the exact single-Mac depth is enabled.
    const enabledAuto = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      recommendedDepth: 3,
      distributedStageSupportsMtp: true,
    });
    assert.equal(enabledAuto.singleMacWouldEnable, true);
    assert.equal(enabledAuto.distributedEnabled, true);
    assert.equal(enabledAuto.effectiveDepth, 3);
    assert.equal(enabledAuto.status, "enabled");
    assert.match(enabledAuto.summary, /enabled at depth 3/u);

    // Explicit depth overrides autoEnable: false and recommendedDepth.
    const explicitOverride = evaluateDistributedMtpPlan({
      topology,
      hasMtpHead: true,
      recommendedDepth: 3,
      requestedDepth: 2,
      autoEnable: false,
      distributedStageSupportsMtp: true,
    });
    assert.equal(explicitOverride.effectiveDepth, 2);
    assert.equal(explicitOverride.status, "enabled");
  }

  const pipelinePreview = describeMlxRingPlanPreview({
    backend: "ring",
    mtp: { hasMtpHead: true, recommendedDepth: 3, distributedStageSupportsMtp: true },
  });
  assert.match(pipelinePreview, /authenticated TLS ring/u);
  assert.match(pipelinePreview, /enabled at depth 3 across pipeline stages/u);

  const tpPreview = describeTensorParallelPlan(
    { backend: "jaccl" },
    { hasMtpHead: true, recommendedDepth: 2, distributedStageSupportsMtp: false },
  );
  assert.match(tpPreview, /JACCL RDMA.*direct Thunderbolt.*macOS RDMA enabled.*RDMA in Recovery/u);
  assert.match(tpPreview, /refused fail-closed for tensor-split ranks/u);
});

test("row 2455: link-local (169.254.0.0/16 and fe80::) and Wi-Fi plan-preview warnings", () => {
  assert.equal(isLinkLocalAddress("169.254.0.1"), true);
  assert.equal(isLinkLocalAddress("169.254.255.254"), true);
  assert.equal(isLinkLocalAddress("fe80::1"), true);
  assert.equal(isLinkLocalAddress("[fe80::a1b2:c3d4]"), true);
  assert.equal(isLinkLocalAddress("FE80::1%bridge0"), true);
  assert.equal(isLinkLocalAddress("febf::1"), true);
  assert.equal(isLinkLocalAddress("169.253.0.1"), false);
  assert.equal(isLinkLocalAddress("192.168.1.10"), false);
  assert.equal(isLinkLocalAddress("fc00::1"), false);
  assert.equal(isLinkLocalAddress("fec0::1"), false);
  assert.equal(isLinkLocalAddress("fe80.example.com"), false);

  const ipv4Warnings = mlxRingLinkWarnings([
    { rank: 0, host: "169.254.80.1" },
    { rank: 1, host: "169.254.80.2" },
  ]);
  assert.equal(ipv4Warnings.length, 1);
  assert.match(ipv4Warnings[0]!, /Rank 0, 1 use a self-assigned link-local \(169\.254\.0\.0\/16 or fe80::\)/u);

  const ipv6Warnings = mlxRingLinkWarnings([
    { rank: 0, host: "fe80::1%bridge0" },
    { rank: 1, host: "192.168.80.2" },
  ]);
  assert.equal(ipv6Warnings.length, 1);
  assert.match(ipv6Warnings[0]!, /Rank 0 use a self-assigned link-local/u);

  const wifiWarnings = mlxRingLinkWarnings(
    [
      { rank: 0, host: "10.0.0.10" },
      { rank: 1, host: "10.0.0.11", linkKind: "wifi" },
    ],
    [{ name: "en0", address: "10.0.0.10", kind: "wifi" }],
  );
  assert.equal(wifiWarnings.length, 2);
  assert.match(wifiWarnings[0]!, /Rank 0 \(10\.0\.0\.10\) is on this Mac's Wi-Fi \(en0\)/u);
  assert.match(wifiWarnings[1]!, /Rank 1 \(10\.0\.0\.11\) uses a Wi-Fi link/u);

  const clean = mlxRingLinkWarnings(
    [
      { rank: 0, host: "192.168.77.1", linkKind: "thunderbolt-bridge" },
      { rank: 1, host: "192.168.77.2", linkKind: "thunderbolt-bridge" },
    ],
    [{ name: "bridge0", address: "192.168.77.1", kind: "thunderbolt-bridge" }],
  );
  assert.deepEqual(clean, []);
});

test("row 2399: explicit ring vs JACCL backend config validation and coordinator link warnings", () => {
  const base = { groupFile: "/tp/group.json", pskFile: "/tp/tp.psk", modelDir: "/models/qwen3" };
  const parsedRing = tensorParallelConfigSchema.parse(base);
  assert.equal(parsedRing.backend, "ring");

  const parsedJaccl = tensorParallelConfigSchema.parse({
    ...base,
    backend: "jaccl",
    jacclDevicesFile: "/tp/devices.json",
    jacclCoordinator: "192.168.77.1:50000",
  });
  assert.equal(parsedJaccl.backend, "jaccl");
  assert.throws(() => tensorParallelConfigSchema.parse({ ...base, backend: "jaccl" }), /devices matrix/u);
  assert.throws(
    () => tensorParallelConfigSchema.parse({ ...base, backend: "ring", jacclCoordinator: "192.168.77.1:50000" }),
    /JACCL options need backend/u,
  );

  const group = mlxRingGroupFileSchema.parse({
    groupID: "tb-jaccl",
    ranks: [
      { host: "192.168.77.1", port: 47101 },
      { host: "192.168.77.2", port: 47101 },
    ],
    backend: "jaccl",
    jaccl: { devicesFile: "/tp/devices.json", coordinator: "192.168.77.1:50000" },
  });
  assert.equal(mlxRingGroupProblem(group), null);

  assert.equal(extractEndpointHost("169.254.10.1:50000"), "169.254.10.1");
  assert.equal(extractEndpointHost("[fe80::1]:50000"), "fe80::1");
  assert.equal(extractEndpointHost("fe80::1"), "fe80::1");

  const tpLinkLocalWarnings = tensorParallelLinkWarnings({
    backend: "jaccl",
    jacclCoordinator: "[fe80::1]:50000",
  });
  assert.equal(tpLinkLocalWarnings.length, 1);
  assert.match(tpLinkLocalWarnings[0]!, /JACCL coordinator \(fe80::1\) uses a self-assigned link-local/u);

  const tpWifiWarnings = tensorParallelLinkWarnings(
    { backend: "jaccl", jacclCoordinator: "10.0.0.5:50000" },
    [{ rank: 0, host: "169.254.10.1" }],
    [{ name: "en0", address: "10.0.0.5", kind: "wifi" }],
  );
  assert.equal(tpWifiWarnings.length, 2);
  assert.match(tpWifiWarnings[0]!, /self-assigned link-local/u);
  assert.match(tpWifiWarnings[1]!, /Wi-Fi \(en0\)/u);

  const validatedState = tensorParallelStateSchema.parse({
    process: "stopped",
    baseline: { state: "idle" },
    linkWarnings: tpWifiWarnings,
  });
  assert.equal(validatedState.linkWarnings?.length, 2);
});
