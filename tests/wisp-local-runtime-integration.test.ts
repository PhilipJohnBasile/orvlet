// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test tests/wisp-local-runtime-integration.test.ts
// Pure-CPU verification of Wisp local runtime templates, signature-gated detection, model
// discovery, /doctor inspection, and editor FIM completion wiring (specs/wisp-local-runtime-integration.md).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  ProviderApiConfig,
  ProviderConfig,
  createRegistryModelConfig,
  createRegistryProviderConfig,
  isLoopbackNonian,
  parseOrvletBuiltinModelConfigRules,
  parseOrvletBuiltinProviderConfigRules,
  nonianProtocol,
  wispRookProtocol,
} from "../packages/provider/src/index.js";
import { discoveredModelConfig } from "../packages/services/src/model-provider/providerModelDiscoveryService.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.js";
import { inspectLocalRuntime } from "../packages/shared/src/local-runtime-inspection.js";
import { formatProviderDisplayName } from "../packages/shared/src/model-display-name.js";
import {
  WISP21_PRO_APPROX_BYTES,
  WISP21_PRO_REPOSITORY,
  detectFimFormat,
  isNonianModelId,
  isNonianScaleModelId,
  isWisp21ModelId,
} from "../packages/shared/src/index.js";
import { discoverProviderModels } from "../packages/services/src/model-provider/providerModelDiscovery.js";
import {
  LOCAL_RUNTIME_CANDIDATES,
  probeLocalRuntimes,
} from "../packages/services/src/model-provider/providerLocalRuntimeDetection.js";
import { createEditorCompletionService } from "../packages/services/src/editor-completions/editorCompletionService.js";
import { supportsPreviews } from "../packages/services/src/editor-completions/fimRequest.js";

type RouteAnswer = { status: number; json?: unknown; sse?: string };

async function withLoopbackServer(
  handler: (req: IncomingMessage, body: string) => RouteAnswer,
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      const answer = handler(req, body);
      if (answer.sse !== undefined) {
        res.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(answer.sse);
        return;
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("bundled catalog defines the Rook, Wisp Gateway, Wisp FIM and Kapitsa templates", async () => {
  const catalog = JSON.parse(
    await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
  );
  assert.ok(Number.isInteger(catalog.revision) && catalog.revision >= 58);
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(catalog.config.providerConfigRules);

  for (const [id, expectedUrl, displayName] of [
    ["wisp-rook", "http://127.0.0.1:8238/v1", "Wisp Rook"],
    ["wisp-rook-product", "http://127.0.0.1:8080/v1", "Wisp Rook (product adapter)"],
    ["wisp-gateway", "http://127.0.0.1:8090/v1", "Wisp Gateway"],
    ["wisp-fim", "http://127.0.0.1:8092/v1", "Wisp FIM"],
    ["kapitsa-openai", "http://127.0.0.1:8238/v1", "Kapitsa (OpenAI)"],
  ] as const) {
    const template = providerTemplates.get(id);
    assert.ok(template, `missing template ${id}`);
    const config = template.config.toJSON();
    assert.equal(config.api?.type, "openai-chat-completions");
    assert.equal(config.api?.baseUrl, expectedUrl);
    assert.equal(config.access?.apiKeyRequired, undefined, `${id} should allow keyless loopback`);
    assert.equal(formatProviderDisplayName(id), displayName);
  }
  assert.ok(LOCAL_RUNTIME_CANDIDATES.some((c) => c.templateId === "wisp-gateway" && c.requiresIdentification));
  assert.ok(LOCAL_RUNTIME_CANDIDATES.some((c) => c.templateId === "wisp-fim" && c.requiresIdentification));
  assert.ok(LOCAL_RUNTIME_CANDIDATES.some((c) => c.templateId === "kapitsa-openai" && c.requiresIdentification));
});

test("Wisp Gateway is detected, discovers tool+reasoning agent tiers, and reports /doctor LoRA status safely", async () => {
  await withLoopbackServer(
    (req) => {
      if (req.url === "/health") {
        return {
          status: 200,
          json: {
            status: "ok",
            tiers: { fim: "http://127.0.0.1:8092", fast_35b: "http://127.0.0.1:8291", deep_180b: "http://127.0.0.1:8292" },
            skill_aliases: ["locate", "patch", "verify"],
          },
        };
      }
      if (req.url === "/v1/models") {
        return {
          status: 200,
          json: {
            object: "list",
            data: [
              { id: "wisp-2.1-1.5b-fim", object: "model", owned_by: "wisp-local", tier: "fim" },
              { id: "completion-alias", object: "model", owned_by: "wisp-local", tier: "fim", supports_tools: true },
              { id: "wisp-local-fast", object: "model", owned_by: "wisp-local", tier: "fast" },
              { id: "wisp-local-deep", object: "model", owned_by: "wisp-local", tier: "deep" },
              { id: "wisp-auto", object: "model", owned_by: "wisp-local", tier: "auto" },
            ],
          },
        };
      }
      if (req.url === "/v1/lora/status") {
        return {
          status: 200,
          json: { attached: true, lora_dir: "/private/local/path/adapters_sft_r1_attn_gdn_only", modules: 130 },
        };
      }
      return { status: 404, json: { error: "not found" } };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((c) => c.templateId === "wisp-gateway")!;
      const [probed] = await probeLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(probed?.runtime.runtime, "wisp-gateway");
      assert.equal(probed?.runtime.templateId, "wisp-gateway");
      assert.deepEqual(probed?.runtime.modelIds, [
        "wisp-auto",
        "wisp-local-deep",
        "wisp-local-fast",
      ]);

      const discovered = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(discovered.runtime, "wisp-gateway");
      const fast = discovered.models.find((m) => m.modelId === "wisp-local-fast");
      const fim = discovered.models.find((m) => m.modelId === "wisp-2.1-1.5b-fim");
      const alias = discovered.models.find((m) => m.modelId === "completion-alias");
      assert.equal(fast?.kind, "chat");
      assert.equal(fast?.supportsToolCall, true);
      assert.equal(fast?.supportsReasoning, true);
      assert.equal(fim?.kind, "completion");
      assert.equal(fim?.tier, "fim");
      assert.equal(fim?.supportsToolCall, undefined);
      assert.equal(fim?.supportsReasoning, undefined);
      assert.equal(alias?.kind, "completion");
      assert.equal(alias?.tier, "fim");
      assert.equal(alias?.supportsToolCall, undefined);
      assert.equal(alias?.supportsReasoning, undefined);

      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "wisp-gateway");
      assert.equal(doctor?.name, "Wisp Gateway");
      assert.equal(doctor?.health, "ok");
      const joinedNotes = doctor?.notes.join(" ") ?? "";
      assert.match(joinedNotes, /Configured tiers: fim, fast_35b, deep_180b/u);
      assert.match(joinedNotes, /LoRA skill aliases: locate, patch, verify/u);
      assert.match(joinedNotes, /adapters_sft_r1_attn_gdn_only, 130 modules/u);
      assert.equal(joinedNotes.includes("/private/local/path"), false, "never echo full adapter filesystem paths");
    },
  );
});

test("Wisp FIM daemon and keyless OpenAI Kapitsa-Wisp servers are detected and inspected cleanly", async () => {
  await withLoopbackServer(
    (req) => {
      if (req.url === "/health") {
        return {
          status: 200,
          json: {
            status: "ok",
            model: "Wisp-2.1-1.5B-Pro-MLX",
            profile: "fp32",
            architecture: "qwen2_eagle3_v2",
            hvd_gating: true,
            pld_max_draft: 4,
          },
        };
      }
      if (req.url === "/v1/models") {
        return { status: 200, json: { object: "list", data: [{ id: "Wisp-2.1-1.5B-Pro-MLX", object: "model", owned_by: "wisp" }] } };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((c) => c.templateId === "wisp-fim")!;
      const [probed] = await probeLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(probed?.runtime.runtime, "wisp-fim");
      assert.equal(probed?.runtime.templateId, "wisp-fim");
      assert.deepEqual(probed?.runtime.modelIds, []);
      assert.equal(probed?.result?.models.length, 1);
      assert.equal(probed?.result?.models[0]?.modelId, "Wisp-2.1-1.5B-Pro-MLX");
      assert.equal(probed?.result?.models[0]?.kind, "completion");
      assert.equal(probed?.result?.models[0]?.supportsToolCall, undefined);
      assert.equal(probed?.result?.models[0]?.supportsReasoning, undefined);

      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "wisp-fim");
      assert.match(doctor?.notes.join(" ") ?? "", /Wisp-2\.1-1\.5B-Pro-MLX \(fp32\)/u);
      assert.match(doctor?.notes.join(" ") ?? "", /HVD gating on, PLD max draft 4/u);
    },
  );

  await withLoopbackServer(
    (req) => {
      if (req.url === "/health") return { status: 200, json: { status: "ok" } };
      if (req.url === "/cluster") {
        return {
          status: 200,
          json: { proto: 1, chip: "Apple M5 Max", budget_gb: 96, tok_s: 340, version: "0.2.40", model: "wisp-local" },
        };
      }
      if (req.url === "/v1/models") {
        return {
          status: 200,
          json: {
            data: [
              { id: "wisp-local", object: "model", active: true, downloaded: true, context_length: 262_144, context_fit: 131_072 },
            ],
          },
        };
      }
      if (req.url === "/v1/lora/status") return { status: 200, json: { attached: false } };
      return { status: 404, json: {} };
    },
    async (origin) => {
      const candidate = LOCAL_RUNTIME_CANDIDATES.find((c) => c.templateId === "kapitsa-openai")!;
      const [probed] = await probeLocalRuntimes({ candidates: [{ ...candidate, baseUrl: `${origin}/v1` }] });
      assert.equal(probed?.runtime.runtime, "kapitsa");
      assert.equal(probed?.runtime.templateId, "kapitsa-openai");
      assert.equal(probed?.runtime.requiresApiKey, undefined);

      const discovered = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(discovered.runtime, "kapitsa");
      assert.equal(discovered.models[0]?.contextWindow, 131_072);
      assert.equal(discovered.models[0]?.supportsToolCall, true);
      assert.equal(discovered.models[0]?.supportsToolImageUrl, true);
      assert.equal(discovered.models[0]?.loaded, true);

      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "kapitsa");
      assert.equal(doctor?.version, "0.2.40");
      assert.match(doctor?.notes.join(" ") ?? "", /Apple M5 Max \(96 GB budget\)/u);
      assert.match(doctor?.notes.join(" ") ?? "", /Runtime LoRA: detached/u);
    },
  );
});

test("generic servers on Wisp/Kapitsa ports are not misidentified", async () => {
  await withLoopbackServer(
    (req) =>
      req.url === "/v1/models"
        ? { status: 200, json: { object: "list", data: [{ id: "generic-model", object: "model" }] } }
        : { status: 404, json: {} },
    async (origin) => {
      const candidates = LOCAL_RUNTIME_CANDIDATES.filter((c) =>
        ["wisp-gateway", "wisp-fim", "kapitsa-openai"].includes(c.templateId),
      ).map((c) => ({ ...c, baseUrl: `${origin}/v1` }));
      const detected = await probeLocalRuntimes({ candidates });
      assert.deepEqual(detected, []);
    },
  );
});

test("editor inline completions work with Wisp FIM loopback servers and mounted Wisp-2.1 engine models", async () => {
  assert.equal(WISP21_PRO_REPOSITORY, "philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX");
  assert.ok(WISP21_PRO_APPROX_BYTES > 1_500_000_000);
  assert.equal(isWisp21ModelId("library/bolt/Wisp-2.1-1.5B-Pro-MLX"), true);
  assert.equal(isWisp21ModelId("library/bolt/Wisp-2.1-1.5B-Pro"), true);
  assert.equal(isWisp21ModelId("wisp-2.1-1.5b-fim"), true);
  assert.equal(isWisp21ModelId("Wisp-2-0.8B-MLX-8bit"), false);

  const seenRoutes: Array<{ url: string; body: Record<string, unknown> }> = [];
  await withLoopbackServer(
    (req, rawBody) => {
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      seenRoutes.push({ url: req.url ?? "", body: parsed });
      if (req.url === "/v1/completions") {
        return {
          status: 200,
          json: {
            id: "cmpl-1",
            object: "text_completion",
            choices: [{ text: "return a + b", index: 0, finish_reason: "stop" }],
          },
        };
      }
      if (req.url === "/v1/fim/completions") {
        return {
          status: 200,
          sse: `data: ${JSON.stringify({ choices: [{ text: "return a + b", finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const fimService = createEditorCompletionService({
        currentModel: async () => ({ providerId: "wisp-fim", modelId: "Wisp-2.1-1.5B-Pro-MLX" }),
        describeProvider: () => ({
          providerId: "wisp-fim",
          name: "Wisp FIM",
          apiType: "openai-chat-completions",
          baseUrl: `${origin}/v1`,
          local: true,
          keyless: true,
          privacyFilter: false,
          engine: false,
        }),
        generateText: async () => {
          throw new Error("should use FIM route, not chat path");
        },
        fileAllowed: async () => true,
      });

      const localResult = await fimService.complete({
        requestId: "req-wisp-fim",
        workspacePath: "/tmp/ws",
        path: "/tmp/ws/add.py",
        fileName: "add.py",
        languageId: "python",
        prefix: "def add(a, b):\n    ",
        suffix: "\n",
        indentUnit: "    ",
        multiline: false,
        maxLines: 1,
        fimFormat: "auto",
      });
      assert.equal(localResult.text, "return a + b");
      assert.equal(seenRoutes[0]?.url, "/v1/completions");
      assert.match(String(seenRoutes[0]?.body.prompt), /<\|fim_prefix\|>def add\(a, b\):/u);

      const engineService = createEditorCompletionService({
        currentModel: async () => ({ providerId: "orvlet-engine", modelId: "library/bolt/Wisp-2.1-1.5B-Pro" }),
        describeProvider: () => ({
          providerId: "orvlet-engine",
          name: "Orvlet Engine",
          apiType: "openai-chat-completions",
          baseUrl: "http://127.0.0.1:0/v1",
          local: true,
          keyless: true,
          privacyFilter: false,
          engine: true,
        }),
        engineEndpoint: async () => ({ baseUrl: `${origin}/v1`, token: "0".repeat(64) }),
        generateText: async () => {
          throw new Error("should use structured FIM route");
        },
        fileAllowed: async () => true,
      });

      const engineResult = await engineService.complete({
        requestId: "req-engine-wisp21",
        workspacePath: "/tmp/ws",
        path: "/tmp/ws/add.py",
        fileName: "add.py",
        languageId: "python",
        prefix: "def add(a, b):\n    ",
        suffix: "\n",
        indentUnit: "    ",
        multiline: false,
        maxLines: 1,
        fimFormat: "auto",
        previews: true,
      });
      assert.equal(engineResult.text, "return a + b");
      assert.equal(seenRoutes[1]?.url, "/v1/fim/completions");
      assert.equal(seenRoutes[1]?.body.fim_format, "spm");
    },
  );
});

test("authenticated Wisp FIM with bearer token sends Authorization header and rejects redirects", async () => {
  const token = "wisp-serve-secret-token";
  const seenAuth: Array<string | undefined> = [];
  await withLoopbackServer(
    (req) => {
      if (req.url === "/v1/completions") {
        seenAuth.push(req.headers.authorization);
        if (req.headers.authorization !== `Bearer ${token}`) {
          return { status: 401, json: { error: "unauthorized" } };
        }
        return {
          status: 200,
          json: {
            id: "cmpl-auth-1",
            object: "text_completion",
            choices: [{ text: "return a * b", index: 0, finish_reason: "stop" }],
          },
        };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const authedService = createEditorCompletionService({
        currentModel: async () => ({ providerId: "wisp-fim", modelId: "Wisp-2.1-1.5B-Pro-MLX" }),
        describeProvider: () => ({
          providerId: "wisp-fim",
          name: "Wisp FIM",
          templateId: "wisp-fim",
          apiType: "openai-chat-completions",
          baseUrl: `${origin}/v1`,
          local: true,
          keyless: false,
          bearerAuthFim: true,
          privacyFilter: false,
          engine: false,
        }),
        resolveBearerToken: async (providerId) => (providerId === "wisp-fim" ? token : null),
        generateText: async () => {
          throw new Error("authenticated loopback Wisp FIM must not fall back to chat");
        },
        fileAllowed: async () => true,
      });

      const described = await authedService.describe({ workspacePath: "/tmp/ws", fimFormat: "auto" });
      assert.equal(described.path, "fim");
      assert.equal(described.fimFormat, "qwen");

      const result = await authedService.complete({
        requestId: "req-wisp-fim-auth",
        workspacePath: "/tmp/ws",
        path: "/tmp/ws/mul.py",
        fileName: "mul.py",
        languageId: "python",
        prefix: "def mul(a, b):\n    ",
        suffix: "\n",
        indentUnit: "    ",
        multiline: false,
        maxLines: 1,
        fimFormat: "auto",
      });
      assert.equal(result.status, "ok");
      assert.equal(result.status === "ok" && result.text, "return a * b");
      assert.deepEqual(seenAuth, [`Bearer ${token}`]);
    },
  );
});

test("/doctor respects attached: false even with retained lora_dir and redacts absolute model paths", async () => {
  await withLoopbackServer(
    (req) => {
      if (req.url === "/health") {
        return {
          status: 200,
          json: {
            status: "ok",
            model: "/Users/alice/private/models/Wisp-2.1-1.5B-Pro-MLX",
            architecture: "qwen2_eagle3_v2",
            profile: "fp32",
          },
        };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "wisp-fim");
      const joined = doctor?.notes.join(" ") ?? "";
      assert.match(joined, /FIM model: Wisp-2\.1-1\.5B-Pro-MLX \(fp32\)\./u);
      assert.equal(joined.includes("/Users/alice"), false);
    },
  );

  await withLoopbackServer(
    (req) => {
      if (req.url === "/health") return { status: 200, json: { status: "ok" } };
      if (req.url === "/cluster") {
        return {
          status: 200,
          json: {
            proto: 1,
            chip: "Apple M5 Max",
            budget_gb: 96,
            tok_s: 340,
            version: "0.2.40",
            model: "C:\\Users\\alice\\models\\wisp-local",
          },
        };
      }
      if (req.url === "/v1/lora/status") {
        return {
          status: 200,
          json: { attached: false, lora_dir: "/private/adapters/retained-lora", modules: 130 },
        };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "kapitsa");
      const joined = doctor?.notes.join(" ") ?? "";
      assert.match(joined, /Active model: wisp-local\./u);
      assert.equal(joined.includes("C:\\Users\\alice"), false);
      assert.match(joined, /Runtime LoRA: detached \(base weights\)\./u);
      assert.equal(joined.includes("retained-lora"), false);
    },
  );
});

for (const templateId of ["wisp-rook", "wisp-rook-product"]) {
  test(`${templateId} editor sends a structured fill and drops a late response after cancellation`, { timeout: 8000 }, async () => {
    const product = templateId === "wisp-rook-product";
    const request = {
      requestId: "rook-editor", workspacePath: "/tmp/ws", path: "/tmp/ws/add.py",
      fileName: "add.py", languageId: "python", prefix: product ? "# <|fim_prefix|> α\n    " : "def add(a, b):\n    ", suffix: "\n",
      indentUnit: "    ", multiline: false, maxLines: 1, fimFormat: "auto" as const, previews: true,
    };
    const received: Array<{ url: string; body: unknown }> = [];
    await withLoopbackServer((req, raw) => {
      received.push({ url: req.url!, body: JSON.parse(raw) });
      if (req.url !== (product ? "/fill" : "/v1/fim/completions")) return { status: 404 };
      return product
        ? { status: 200, json: { text: "return a + b", fill_b64: "cmV0dXJuIGEgKyBi", finish_reason: "stop" } }
        : { status: 200, json: { choices: [{ text: "return a + b" }] } };
    }, async origin => {
      let late = false;
      const started = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      const service = createEditorCompletionService({
        currentModel: async () => ({ providerId: "rook-local", modelId: "wisp-rook" }),
        describeProvider: () => ({ providerId: "rook-local", name: "Wisp Rook", apiType: "openai-chat-completions",
          templateId, baseUrl: origin + "/v1", local: true, keyless: true, privacyFilter: false, engine: false }),
        generateText: async () => { throw new Error("Unexpected chat fallback"); },
        fileAllowed: async () => true,
        fetch: async (url, init) => {
          const response = await fetch(url, init);
          if (late) {
            started.resolve(init!.signal!);
            await release.promise;
          }
          return response;
        },
      });
      const descriptor = await service.describe({ workspacePath: request.workspacePath, fimFormat: request.fimFormat });
      assert.equal(descriptor.path, "fim");
      assert.ok(!descriptor.previews);
      const result = await service.complete(request);
      assert.equal(result.text, "return a + b", JSON.stringify(result));
      assert.deepEqual(received, product ? [{ url: "/fill", body: { prefix: request.prefix, suffix: request.suffix } }]
        : [{ url: "/v1/fim/completions", body: { model: "wisp-rook", prefix: request.prefix,
        suffix: request.suffix, max_tokens: 64, stream: false } }]);
      const previews: string[] = [];
      const subscription = service.onDynamicCompletionPreview(request.requestId)(text => previews.push(text));
      late = true;
      const pending = service.complete(request);
      const signal = await started.promise;
      await service.cancel({ requestId: request.requestId });
      release.resolve();
      assert.ok(signal.aborted);
      assert.deepEqual(await pending, { status: "cancelled" });
      assert.deepEqual(previews, []);
      subscription.dispose();
    });
  });
}

test("drop-in single-model Wisp Qwen4 presets coexist with wisp-rook-product and pass reasoning_effort cleanly", { timeout: 10000 }, async () => {
  const raw = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(raw.config.providerConfigRules);
  const modelRules = parseOrvletBuiltinModelConfigRules(raw.config.modelConfigRules);

  const localPresets = [
    { templateId: "omlx", runtime: "omlx" as const, modelId: "wisp/Qwen4-35B-A3B-concise-4bit" },
    { templateId: "lm-studio", runtime: "lm-studio" as const, modelId: "Qwen4-35B-A3B-Q4_K_M" },
    { templateId: "ollama", runtime: "ollama" as const, modelId: "qwen4-35b-a3b:q4_k_m" },
    { templateId: "osaurus", runtime: "osaurus" as const, modelId: "Qwen/Qwen4-35B-A3B" },
    { templateId: "rapid-mlx", runtime: "rapid-mlx" as const, modelId: "wisp-qwen4-concise-mlx" },
    { templateId: "inco-splash", runtime: "inco-splash" as const, modelId: "qwen4_35b_a3b" },
  ];

  // Confirm wisp-rook-product and legacy wisp-rook remain distinct alongside all six standard presets.
  assert.ok(providerTemplates.get("wisp-rook-product"));
  assert.ok(providerTemplates.get("wisp-rook"));

  for (const preset of localPresets) {
    const template = providerTemplates.get(preset.templateId);
    assert.ok(template, `${preset.templateId} preset exists`);
    const baseUrl = template.config.toJSON().api?.baseUrl;
    assert.ok(baseUrl, `${preset.templateId} defines a loopback baseUrl`);
    assert.equal(template.config.toJSON().api?.type, "openai-chat-completions");
    assert.equal(wispRookProtocol(preset.modelId, baseUrl, preset.templateId), undefined);

    const inherited = modelRules.resolve({
      templateId: preset.templateId,
      providerId: `local-${preset.templateId}`,
      modelId: preset.modelId,
      baseUrl,
      apiType: "openai-chat-completions",
    });
    const inheritedJson = inherited.toJSON();
    assert.deepEqual(
      inheritedJson.optionSpecs?.reasoningLevel?.values,
      ["default", "none", "low", "high", "xhigh"],
      preset.templateId,
    );

    // Discovery reporting supportsReasoning must preserve the Qwen4 effort levels instead of
    // downgrading to binary disabled/enabled LOCAL_REASONING_MAP.
    const discovered = discoveredModelConfig(
      inheritedJson as never,
      {
        modelId: preset.modelId,
        kind: "chat",
        contextWindow: 32768,
        supportsToolCall: true,
        supportsReasoning: true,
      },
      {
        localChatCompletions: true,
        runtime: preset.runtime,
        apiType: "openai-chat-completions",
      },
    ) as {
      properties: { contextWindow: number };
      optionSpecs: { reasoningLevel: { values: string[]; map: string }; maxOutputTokens: { max: number } };
    };
    assert.equal(discovered.properties.contextWindow, 32768);
    assert.equal(discovered.optionSpecs.maxOutputTokens.max, 16384);
    assert.deepEqual(discovered.optionSpecs.reasoningLevel.values, ["default", "none", "low", "high", "xhigh"]);
  }

  // Verify wire passthrough over real loopback HTTP for all six presets (including default, off, low, high, xhigh).
  const receivedBodies: Record<string, unknown>[] = [];
  await withLoopbackServer(
    (req, body) => {
      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        receivedBodies.push(parsed);
        return {
          status: 200,
          sse: [
            `data: ${JSON.stringify({ id: "dropin", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "dropin", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
        };
      }
      return { status: 404, json: {} };
    },
    async (origin) => {
      const adapter = new AiSdkModelAdapter({ env: {} });
      const levels = [
        { level: "default", expectedEffort: undefined },
        { level: "none", expectedEffort: "off" },
        { level: "low", expectedEffort: "low" },
        { level: "high", expectedEffort: "high" },
        { level: "xhigh", expectedEffort: "xhigh" },
      ] as const;

      for (const preset of localPresets) {
        const template = providerTemplates.get(preset.templateId)!;
        const baseUrl = `${origin}/v1`;
        const provider = createRegistryProviderConfig(
          template.config.overlay(
            new ProviderConfig({
              group: "standard-personal",
              api: new ProviderApiConfig({ baseUrl }),
            }),
          ),
        );
        assert.ok(provider.ok);
        const resolved = createRegistryModelConfig(
          modelRules.resolve({
            templateId: preset.templateId,
            providerId: `local-${preset.templateId}`,
            modelId: preset.modelId,
            baseUrl,
            apiType: "openai-chat-completions",
          }),
        );
        assert.ok(resolved.ok);

        for (const { level, expectedEffort } of levels) {
          const beforeCount = receivedBodies.length;
          const model = adapter.createModel({
            providerId: `local-${preset.templateId}`,
            providerTemplateId: preset.templateId,
            modelId: preset.modelId,
            providerConfig: provider.config,
            modelConfig: resolved.config,
            options: { reasoningLevel: level, maxOutputTokens: 256 },
          });
          let streamed = "";
          for await (const event of model.streamText({
            messages: [{ role: "user", content: "ping" }],
            tools: [],
          })) {
            if (event.type === "text_delta") streamed += event.text;
          }
          assert.equal(streamed, "ok");
          assert.equal(receivedBodies.length, beforeCount + 1);
          const wireBody = receivedBodies.at(-1)!;
          assert.equal(wireBody.model, preset.modelId);
          assert.equal(wireBody.stream, true, `${preset.templateId}/${level} keeps SSE streaming`);
          assert.equal(
            wireBody.reasoning_effort,
            expectedEffort,
            `${preset.templateId}/${level} reasoning_effort`,
          );
        }
      }
    },
  );
  assert.equal(receivedBodies.length, localPresets.length * 5);
});

test("Nonian 1.0 templates, wire protocol, FIM format, and Nonian Scale detection coexist cleanly with legacy Wisp Rook", async () => {
  const builtin = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(builtin.config.providerConfigRules);
  const modelRules = parseOrvletBuiltinModelConfigRules(builtin.config.modelConfigRules);

  assert.ok(providerTemplates.get("nonian"), "nonian template exists");
  assert.ok(providerTemplates.get("nonian-product"), "nonian-product template exists");
  assert.equal(formatProviderDisplayName("nonian"), "Nonian");
  assert.equal(formatProviderDisplayName("nonian-product"), "Nonian (product adapter)");

  assert.equal(isLoopbackNonian("nonian", "http://127.0.0.1:8238/v1"), true);
  assert.equal(isLoopbackNonian("nonian-1.0", "http://127.0.0.1:8080/v1"), true);
  assert.equal(isLoopbackNonian("nonian-concise", "http://127.0.0.1:8080/v1"), true);
  assert.equal(isLoopbackNonian("nonian", "https://nonian.example/v1"), false);
  assert.equal(nonianProtocol("nonian", "http://127.0.0.1:8080/v1", "nonian-product"), "product");
  assert.equal(nonianProtocol("nonian", "http://127.0.0.1:8238/v1", "nonian"), "gateway");
  assert.equal(wispRookProtocol("nonian-mac", "http://127.0.0.1:8080/v1", "nonian-product"), "product");
  assert.equal(wispRookProtocol("wisp-rook", "http://127.0.0.1:8080/v1", "wisp-rook-product"), "product");

  assert.equal(isNonianModelId("Nonian-Scale-1.0-1.5B-MLX-8bit"), true);
  assert.equal(isNonianScaleModelId("Nonian-Scale-1.0-1.5B-MLX-8bit"), true);
  assert.equal(isWisp21ModelId("Nonian-Scale-1.0-1.5B-MLX-8bit"), true);
  assert.equal(detectFimFormat("Nonian-Scale-1.0-1.5B-MLX-8bit"), "qwen");
  assert.equal(detectFimFormat("nonian"), "qwen");

  const resolvedProduct = createRegistryModelConfig(
    modelRules.resolve({
      templateId: "nonian-product",
      providerId: "nonian-local",
      modelId: "nonian",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiType: "openai-chat-completions",
    }),
  );
  assert.ok(resolvedProduct.ok);
  assert.equal(resolvedProduct.config.properties.contextWindow, 32768);
  assert.equal(resolvedProduct.config.properties.supportsToolCall, true);

  // Nonian Scale 1.5B must NOT inherit the 256k Qwen4 Main Scale context window.
  const resolvedScale = createRegistryModelConfig(
    modelRules.resolve({
      templateId: "orvlet-engine",
      providerId: "engine",
      modelId: "Nonian-Scale-1.0-1.5B-MLX-8bit",
      baseUrl: "http://127.0.0.1:8080/v1",
      apiType: "openai-chat-completions",
    }),
  );
  assert.ok(resolvedScale.ok);
  assert.notEqual(resolvedScale.config.properties.contextWindow, 262144);
});

test("Nonian 1.0 product daemon (wisp-rook on :8080) resolves 32k/4k envelope, detects as nonian-product, routes /fill, and supports Nonian-1.0/editor library mounts", async () => {
  const builtin = JSON.parse(await readFile(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"));
  assert.ok(Number.isInteger(builtin.revision) && builtin.revision >= 61);
  const { providerTemplates } = parseOrvletBuiltinProviderConfigRules(builtin.config.providerConfigRules);
  const modelRules = parseOrvletBuiltinModelConfigRules(builtin.config.modelConfigRules);

  // 1. Both nonian-product and nonian templates configure wisp-rook with Nonian 1.0's strict 32768 / 4096 envelope.
  for (const templateId of ["nonian-product", "nonian"] as const) {
    const resolved = createRegistryModelConfig(
      modelRules.resolve({
        templateId,
        providerId: `${templateId}-local`,
        modelId: "wisp-rook",
        baseUrl: templateId === "nonian-product" ? "http://127.0.0.1:8080/v1" : "http://127.0.0.1:8238/v1",
        apiType: "openai-chat-completions",
      }),
    );
    assert.ok(resolved.ok, `${templateId}/wisp-rook must resolve`);
    assert.equal(resolved.config.properties.contextWindow, 32768);
    assert.equal(resolved.config.properties.supportsToolCall, true);
    assert.equal(resolved.config.optionSpecs.maxOutputTokens.max, 4096);
    assert.deepEqual(resolved.config.optionSpecs.reasoningLevel.values, ["default", "none", "low", "high", "xhigh"]);
  }

  // 2. Local runtime detection on the shared :8080 candidate classifies Nonian 1.0 as nonian-product (not llama-cpp),
  //    discovery enriches 32768/4096/tools/reasoning/loaded from /health, /doctor reports Nonian 1.0,
  //    chat sends strict reasoning_effort ("off" for "none", never "none") + <= 4096 max_completion_tokens,
  //    and editor FIM routes strictly to POST /fill.
  const chatBodies: Record<string, unknown>[] = [];
  const fillBodies: Record<string, unknown>[] = [];
  await withLoopbackServer(
    (req, body) => {
      if (req.url === "/health") {
        return {
          status: 200,
          json: {
            mode: "serve",
            status: "ok",
            model: "wisp-rook",
            chat_max_new_tokens: 4096,
            trunk_context_tokens: 32768,
          },
        };
      }
      if (req.url === "/v1/models") {
        return {
          status: 200,
          json: {
            object: "list",
            data: [{ id: "wisp-rook", object: "model", owned_by: "rook", created: 0 }],
          },
        };
      }
      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        chatBodies.push(parsed);
        return {
          status: 200,
          sse: [
            `data: ${JSON.stringify({ id: "nonian-1", object: "chat.completion.chunk", created: 1, model: "wisp-rook", choices: [{ index: 0, delta: { role: "assistant", content: "NONIAN_OK" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "nonian-1", object: "chat.completion.chunk", created: 1, model: "wisp-rook", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
        };
      }
      if (req.url === "/fill") {
        fillBodies.push(JSON.parse(body) as Record<string, unknown>);
        return {
          status: 200,
          json: { fill_b64: Buffer.from("return a + b;").toString("base64"), text: "return a + b;", finish_reason: "stop" },
        };
      }
      return { status: 404, json: { error: { message: "Unknown route" } } };
    },
    async (origin) => {
      const candidate8080 = LOCAL_RUNTIME_CANDIDATES.find((c) => c.baseUrl === "http://127.0.0.1:8080/v1")!;
      const [probed] = await probeLocalRuntimes({ candidates: [{ ...candidate8080, baseUrl: `${origin}/v1` }] });
      assert.equal(probed?.runtime.runtime, "nonian");
      assert.equal(probed?.runtime.templateId, "nonian-product");
      assert.equal(probed?.runtime.name, "Nonian 1.0");
      assert.deepEqual(probed?.runtime.modelIds, ["wisp-rook"]);

      const discovered = await discoverProviderModels({ apiType: "openai-chat-completions", baseUrl: `${origin}/v1` });
      assert.equal(discovered.runtime, "nonian");
      assert.equal(discovered.models.length, 1);
      const model = discovered.models[0]!;
      assert.equal(model.modelId, "wisp-rook");
      assert.equal(model.contextWindow, 32768);
      assert.equal(model.maxOutputTokens, 4096);
      assert.equal(model.supportsToolCall, true);
      assert.equal(model.supportsReasoning, true);
      assert.equal(model.loaded, true);

      // Even under a generic custom provider template (without nonian-product templateModelRules),
      // adding a discovered "nonian" model keeps Nonian's strict 4096 cap and native off/low/high/xhigh map.
      const customInherited = modelRules.resolve({
        templateId: "local-openai-compatible",
        providerId: "custom-nonian",
        modelId: "wisp-rook",
        baseUrl: `${origin}/v1`,
        apiType: "openai-chat-completions",
      });
      const customConfig = discoveredModelConfig(customInherited, model, {
        localChatCompletions: true,
        runtime: "nonian",
        apiType: "openai-chat-completions",
      }) as {
        properties: { contextWindow: number; supportsToolCall?: boolean };
        optionSpecs: { maxOutputTokens: { max: number }; reasoningLevel: { values: string[]; map: string } };
      };
      assert.equal(customConfig.properties.contextWindow, 32768);
      assert.equal(customConfig.properties.supportsToolCall, true);
      assert.equal(customConfig.optionSpecs.maxOutputTokens.max, 4096);
      assert.deepEqual(customConfig.optionSpecs.reasoningLevel.values, ["default", "none", "low", "high", "xhigh"]);
      assert.equal(customConfig.optionSpecs.reasoningLevel.map.includes('"off"'), true);
      assert.equal(customConfig.optionSpecs.reasoningLevel.map.includes("chat_template_kwargs"), false);

      // /doctor identifies Nonian 1.0 cleanly.
      const doctor = await inspectLocalRuntime(`${origin}/v1`);
      assert.equal(doctor?.kind, "nonian");
      assert.equal(doctor?.name, "Nonian 1.0");
      assert.equal(doctor?.health, "ok");
      const notes = doctor?.notes.join(" ") ?? "";
      assert.match(notes, /Served model: wisp-rook/u);
      assert.match(notes, /32,768 context tokens, 4,096 max completion tokens/u);

      // Chat stream through nonian-product + wisp-rook respects 4096 cap and maps "none" -> "off".
      const template = providerTemplates.get("nonian-product")!;
      const provider = createRegistryProviderConfig(
        template.config.overlay(
          new ProviderConfig({
            group: "standard-personal",
            api: new ProviderApiConfig({ baseUrl: `${origin}/v1` }),
          }),
        ),
      );
      assert.ok(provider.ok);
      const resolved = createRegistryModelConfig(
        modelRules.resolve({
          templateId: "nonian-product",
          providerId: "nonian-local",
          modelId: "wisp-rook",
          baseUrl: `${origin}/v1`,
          apiType: "openai-chat-completions",
        }),
      );
      assert.ok(resolved.ok);
      const adapter = new AiSdkModelAdapter({ env: {} });
      const runner = adapter.createModel({
        providerId: "nonian-local",
        providerTemplateId: "nonian-product",
        modelId: "wisp-rook",
        providerConfig: provider.config,
        modelConfig: resolved.config,
        options: { reasoningLevel: "none", maxOutputTokens: 4096 },
      });
      let reply = "";
      for await (const event of runner.streamText({
        messages: [{ role: "user", content: "ping" }],
        tools: [],
      })) {
        if (event.type === "text_delta") reply += event.text;
      }
      assert.equal(reply, "NONIAN_OK");
      assert.equal(chatBodies.length, 1);
      assert.equal(chatBodies[0]?.model, "wisp-rook");
      assert.equal(chatBodies[0]?.stream, true);
      assert.equal(chatBodies[0]?.reasoning_effort, "off");
      assert.equal(chatBodies[0]?.max_completion_tokens ?? chatBodies[0]?.max_tokens, 4096);

      // Editor FIM on auto-detected nonian-product + wisp-rook routes to POST /fill with literal prefix/suffix.
      const completionService = createEditorCompletionService({
        currentModel: async () => ({ providerId: "nonian-local", modelId: "wisp-rook" }),
        describeProvider: () => ({
          providerId: "nonian-local",
          name: "Nonian 1.0",
          apiType: "openai-chat-completions",
          baseUrl: `${origin}/v1`,
          local: true,
          keyless: true,
          privacyFilter: false,
          engine: false,
          templateId: "nonian-product",
        }),
        generateText: async () => {
          throw new Error("chat fallback should not be used for nonian-product /fill");
        },
        fileAllowed: async () => true,
        fetch: globalThis.fetch,
      });
      const fill = await completionService.complete({
        requestId: "req-nonian-fill",
        workspacePath: "/workspace",
        path: "/workspace/add.ts",
        fileName: "add.ts",
        languageId: "typescript",
        prefix: "function add(a: number, b: number) {\n  ",
        suffix: "\n}\n",
        indentUnit: "  ",
        multiline: false,
        maxLines: 4,
        fimFormat: "auto",
      });
      assert.equal(fill.text, "return a + b;");
      assert.equal(fillBodies.length, 1);
      assert.deepEqual(fillBodies[0], {
        prefix: "function add(a: number, b: number) {\n  ",
        suffix: "\n}\n",
      });
    },
  );

  // 3. Mounting a Nonian-1.0 snapshot folder directly in Model Library recognizes the bundled editor/ checkpoint.
  for (const editorId of [
    "library/nonian/Nonian-1.0/editor",
    "philipjohnbasile/Nonian-1.0/editor",
    "library/folder/nonian/editor",
  ]) {
    assert.equal(isNonianModelId(editorId), true, `isNonianModelId(${editorId})`);
    assert.equal(isNonianScaleModelId(editorId), true, `isNonianScaleModelId(${editorId})`);
    assert.equal(isWisp21ModelId(editorId), true, `isWisp21ModelId(${editorId})`);
    assert.equal(detectFimFormat(editorId), "qwen", `detectFimFormat(${editorId})`);
    assert.equal(
      supportsPreviews(
        {
          providerId: "orvlet-engine",
          name: "Orvlet Engine",
          apiType: "openai-chat-completions",
          baseUrl: "http://127.0.0.1:41234/v1",
          local: true,
          keyless: false,
          privacyFilter: false,
          engine: true,
          templateId: "orvlet-engine",
        },
        "qwen",
        editorId,
      ),
      true,
      `supportsPreviews(${editorId})`,
    );
  }
  assert.equal(isNonianScaleModelId("philipjohnbasile/Nonian-1.0"), false, "trunk path is not the 1.5B editor checkpoint");
});
