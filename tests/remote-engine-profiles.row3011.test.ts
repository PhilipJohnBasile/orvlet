// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test tests/remote-engine-profiles.row3011.test.ts
// Pure-CPU verification of row 3011 (specs/remote-engine-hardware-profiles.md):
// optimized remote engine device-class profiles, private-network confinement, and loopback stub A/B benchmarks.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  REMOTE_ENGINE_DEVICE_CLASSES,
  REMOTE_ENGINE_DEVICE_SPECS,
  benchmarkRemoteEngineProfile,
  classifyRemoteEngineDevice,
  isPrivateNetworkOrigin,
  resolveRemoteEngineProfile,
} from "../packages/shared/src/remote-engine-profiles.js";

async function withLoopbackStub(
  handler: (body: Record<string, unknown>) => { status: number; json: Record<string, unknown> },
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const ans = handler(parsed);
      res.writeHead(ans.status, { "content-type": "application/json" });
      res.end(JSON.stringify(ans.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("3011: covers all 9 NVIDIA, AMD, and edge device classes with tuned flags per backend", () => {
  assert.deepEqual(REMOTE_ENGINE_DEVICE_CLASSES, [
    "rtx-5090",
    "rtx-4090",
    "rtx-6000-pro",
    "dgx-spark",
    "strix-halo",
    "jetson",
    "raspberry-pi",
    "olares-one",
    "tiiny",
  ]);
  for (const cls of REMOTE_ENGINE_DEVICE_CLASSES) {
    assert.ok(REMOTE_ENGINE_DEVICE_SPECS[cls].displayName.length > 0);
    for (const backend of ["orvlet-engine", "llama.cpp", "vllm"] as const) {
      const { tuned, baseline } = resolveRemoteEngineProfile(cls, backend);
      assert.equal(tuned.tuned, true);
      assert.equal(baseline.tuned, false);
      assert.equal(tuned.deviceClass, cls);
      assert.ok(tuned.cliFlags.length > 0, `${cls}/${backend} should emit tuned flags`);
    }
  }
  // llama.cpp accepts only these KV cache types (`llama-server -ctk fp8` exits "Unsupported cache type").
  const llamaCppKvTypes = new Set(["f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1"]);
  for (const cls of REMOTE_ENGINE_DEVICE_CLASSES) {
    const { tuned } = resolveRemoteEngineProfile(cls, "llama.cpp");
    for (const flag of ["-ctk", "-ctv"]) {
      const value = tuned.cliFlags[tuned.cliFlags.indexOf(flag) + 1];
      assert.ok(llamaCppKvTypes.has(String(value)), `${cls} llama.cpp ${flag} ${String(value)}`);
    }
    assert.ok(llamaCppKvTypes.has(tuned.kvCacheType), `${cls} llama.cpp kvCacheType ${tuned.kvCacheType}`);
  }
  // vLLM keeps its fp8 KV cache.
  const rtx4090Vllm = resolveRemoteEngineProfile("rtx-4090", "vllm").tuned;
  assert.deepEqual(rtx4090Vllm.cliFlags.slice(rtx4090Vllm.cliFlags.indexOf("--kv-cache-dtype"), rtx4090Vllm.cliFlags.indexOf("--kv-cache-dtype") + 2), ["--kv-cache-dtype", "fp8"]);
  assert.equal(rtx4090Vllm.kvCacheType, "fp8");

  const rtx5090 = resolveRemoteEngineProfile("rtx-5090", "vllm").tuned;
  assert.equal(rtx5090.cudaGraphs, true);
  assert.equal(rtx5090.precision, "fp4");
  assert.ok(rtx5090.cliFlags.includes("--quantization") && rtx5090.cliFlags.includes("fp4"));

  const rtx4090Laptop = resolveRemoteEngineProfile("rtx-4090", "llama.cpp", { vramGiBOverride: 16 }).tuned;
  assert.equal(rtx4090Laptop.ncmoe, 24);
  assert.ok(rtx4090Laptop.cliFlags.includes("--n-cpu-moe") && rtx4090Laptop.cliFlags.includes("24"));

  const strixRocm = resolveRemoteEngineProfile("strix-halo", "llama.cpp").tuned;
  const strixVulkan = resolveRemoteEngineProfile("strix-halo", "llama.cpp", { preferVulkanOnAmd: true }).tuned;
  assert.equal(strixRocm.acceleration, "rocm");
  assert.equal(strixVulkan.acceleration, "vulkan");
  assert.ok(strixVulkan.cliFlags.includes("Vulkan0"));

  const pi = resolveRemoteEngineProfile("raspberry-pi", "llama.cpp").tuned;
  assert.equal(pi.acceleration, "cpu-neon");
  assert.equal(pi.gpuLayers, 0);
  assert.equal(pi.maxContextTokens, 4_096);
});

test("3011: hardware probe classifier identifies all 9 device classes and fails closed on unknown hardware", () => {
  assert.equal(classifyRemoteEngineDevice({ gpuName: "NVIDIA GeForce RTX 5090" }), "rtx-5090");
  assert.equal(classifyRemoteEngineDevice({ gpuName: "NVIDIA GeForce RTX 4090 Laptop GPU" }), "rtx-4090");
  assert.equal(classifyRemoteEngineDevice({ gpuName: "NVIDIA RTX PRO 6000 Blackwell" }), "rtx-6000-pro");
  assert.equal(classifyRemoteEngineDevice({ deviceHint: "NVIDIA DGX Spark GB10" }), "dgx-spark");
  assert.equal(classifyRemoteEngineDevice({ gpuName: "AMD Radeon 8060S (Strix Halo)" }), "strix-halo");
  assert.equal(classifyRemoteEngineDevice({ gpuName: "NVIDIA Orin Nano Jetson" }), "jetson");
  assert.equal(classifyRemoteEngineDevice({ deviceHint: "Raspberry Pi 5 BCM2712" }), "raspberry-pi");
  assert.equal(classifyRemoteEngineDevice({ deviceHint: "Olares One" }), "olares-one");
  assert.equal(classifyRemoteEngineDevice({ deviceHint: "Tiiny Pocket" }), "tiiny");
  assert.equal(classifyRemoteEngineDevice({ gpuName: "Unknown Integrated GPU" }), undefined);
});

test("3011: private-network guard keeps all remote engine traffic on the user's LAN/Tailscale", () => {
  for (const allowed of [
    "http://127.0.0.1:8080/v1",
    "http://localhost:8000/v1",
    "http://192.168.1.42:8080/v1",
    "http://10.0.0.12:8000/v1",
    "http://172.20.4.5:8000/v1",
    "http://100.88.12.34:8080/v1",
    "https://workstation.local:8443/v1",
    "http://win-gpu-box:8080/v1",
  ]) {
    assert.equal(isPrivateNetworkOrigin(allowed), true, allowed);
  }
  for (const refused of [
    "https://api.openai.com/v1",
    "https://8.8.8.8:8080/v1",
    "http://172.32.0.1:8080/v1",
    "http://user:pass@192.168.1.42:8080/v1",
    "file:///tmp/model",
    "not-a-url",
  ]) {
    assert.equal(isPrivateNetworkOrigin(refused), false, refused);
  }
});

test("3011: loopback stub benchmark compares tuned vs default profile across all device classes and refuses public hosts", async () => {
  await assert.rejects(
    () => benchmarkRemoteEngineProfile("https://api.example.com/v1", "rtx-5090", "vllm"),
    /Refused non-private remote engine origin/u,
  );

  const seenProfiles: string[] = [];
  await withLoopbackStub(
    (body) => {
      const extra = (body.extra_body ?? {}) as Record<string, unknown>;
      const profile = String(extra.orvlet_profile ?? "default");
      seenProfiles.push(`${String(extra.orvlet_device_class)}:${profile}`);
      return {
        status: 200,
        json: {
          choices: [{ message: { role: "assistant", content: "42" } }],
          timings: { total_ms: profile === "tuned" ? 18.5 : 42.0 },
        },
      };
    },
    async (baseUrl) => {
      for (const cls of REMOTE_ENGINE_DEVICE_CLASSES) {
        const result = await benchmarkRemoteEngineProfile(baseUrl, cls, "llama.cpp");
        assert.equal(result.deviceClass, cls);
        assert.equal(result.beatsDefault, true);
        assert.ok(result.speedupRatio > 2.0, `${cls} speedup ${result.speedupRatio}`);
      }
    },
  );
  assert.equal(seenProfiles.length, REMOTE_ENGINE_DEVICE_CLASSES.length * 2);
});
