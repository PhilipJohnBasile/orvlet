import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { AiSdkModelExecution } from "../apps/orvlet-cli/packages/adapters/src/model/model-execution.ts";
import {
  createModelCredentialDiagnosticRedactor,
  validateModelCredentialHeaders,
} from "../apps/orvlet-cli/packages/adapters/src/model/model-credential-safety.ts";
import { sanitizeModelIODebugRecord } from "../apps/orvlet-cli/packages/adapters/src/model/runner-debug-redaction.ts";
import { recordStreamTextDebug } from "../apps/orvlet-cli/packages/adapters/src/model/runner-debug.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  serializeRegistryProviderConfig,
} from "../packages/provider/src/index.ts";

function fixture() {
  const result = createRegistryProviderConfig(new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig(),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1/v1" }),
  }));
  if (!result.ok) throw new Error("Invalid synthetic provider fixture");
  return {
    providerId: "synthetic-provider",
    modelId: "synthetic-model",
    providerConfig: result.config,
    modelConfig: {
      enabled: true,
      properties: { contextWindow: 8192, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
      optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "off" },
  };
}

test("invalid credential header inputs produce fixed errors without submitted values", () => {
  const marker = "synthetic-invalid-secret";
  for (const input of [
    { apiKey: `${marker}\nsecond-line` },
    { apiKey: `${marker}\rsecond-line` },
    { apiKey: `${marker}\0` },
    { apiKey: `${marker}\u007f` },
    { apiKey: `${marker}\u{1f600}` },
    { headers: { [`Invalid ${marker}`]: "value" } },
    { headers: { [`Invalid:${marker}`]: "value" } },
    { headers: { "": marker } },
    { headers: { "X-Custom": `${marker}\nsecond-line` } },
    { headers: { "X-Custom": `${marker}\0` } },
    { headers: { "X-Custom": `${marker}\u{1f600}` } },
  ]) {
    assert.throws(() => validateModelCredentialHeaders(input), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /invalid HTTP header name or value/);
      assert.equal(error.message.includes(marker), false);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.doesNotThrow(() => validateModelCredentialHeaders({
    apiKey: "synthetic-valid-key",
    headers: { "X-Empty": "", "X-Tab": "one\ttwo", "X-Latin1": "caf\u00e9" },
  }));
});

test("malformed request credentials never enter SDK execution or model I/O logs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-model-invalid-credential-"));
  let executions = 0;
  try {
    const adapter = new AiSdkModelAdapter({
      debugDir: directory,
      env: {},
      retry: { maxAttempts: 1 },
      runtime: {
        generateText: async () => { executions++; throw new Error("Unexpected SDK execution"); },
        streamText: () => { executions++; throw new Error("Unexpected SDK execution"); },
      },
    });
    for (const auth of [
      { apiKey: "synthetic-api-key\ninvalid" },
      { headers: { "X-Custom": "synthetic-custom-secret\ninvalid" } },
      { headers: { "Invalid synthetic-name": "synthetic-header-value" } },
    ]) {
      const model = adapter.createModel({ ...fixture(), requestDependencies: { requestAuth: { source: { resolve: async () => auth } } } });
      const request = { messages: [{ role: "user", content: "Synthetic test" }] } as never;
      await assert.rejects(model.generateText(request), /invalid HTTP header name or value/);
      await assert.rejects(async () => {
        for await (const _event of model.streamText(request)) { /* Exhaust the rejected stream. */ }
      }, /invalid HTTP header name or value/);
    }
    assert.equal(executions, 0);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("credential redaction covers nested diagnostic strings and remains request-local", () => {
  const apiKey = "synthetic-api.+$[]";
  const header = 'synthetic-quoted\\"header';
  const authToken = "synthetic-auth-token";
  const redact = createModelCredentialDiagnosticRedactor({ apiKey, headers: { "X-Custom": header, Authorization: `Bearer ${authToken}` } });
  assert.ok(redact);
  const result = sanitizeModelIODebugRecord({
    error: {
      message: `Provider echoed ${apiKey}`,
      stack: `stack: ${header}`,
      cause: { details: [{ [apiKey]: JSON.stringify(header), encoded: encodeURIComponent(apiKey), message: authToken }] },
    },
    request: { headers: { "X-Custom": header } },
    response: { body: `Echo ${apiKey} and ${header}`, headers: { "X-Arbitrary": authToken } },
  }, redact);
  const serialized = JSON.stringify(result);
  for (const secret of [apiKey, header, authToken, encodeURIComponent(apiKey)]) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal(serialized.includes("synthetic-"), false);
  assert.equal(redact("a different request secret"), "a different request secret");
  const next = createModelCredentialDiagnosticRedactor({ apiKey: "different-synthetic-key" })!;
  assert.equal(next(apiKey), apiKey);
});

for (const fullRetention of [false, true]) {
  test(`actual adapter debug errors exclude valid request credentials, full retention ${fullRetention}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "orvlet-model-error-redaction-"));
    const apiKey = "synthetic-api-key-for-error";
    const header = "synthetic-header-for-error";
    const options = fixture();
    try {
      const adapter = new AiSdkModelAdapter({
        debugDir: directory,
        env: {},
        retry: { maxAttempts: 1 },
        modelIoFullRetentionEnabled: fullRetention,
        runtime: {
          generateText: async () => { throw new Error(`Provider echoed ${apiKey} and ${header}`); },
          streamText: () => { throw new Error("Unexpected stream execution"); },
        },
      });
      const model = adapter.createModel({ ...options, requestDependencies: { requestAuth: { source: { resolve: async () => ({ apiKey, headers: { "X-Custom": header } }) } } } });
      await assert.rejects(model.generateText({ messages: [{ role: "user", content: "Synthetic test" }] } as never));
      const files = await readdir(directory);
      assert.equal(files.length, 1);
      const text = await readFile(join(directory, files[0]!), "utf8");
      assert.equal(text.includes(apiKey), false);
      assert.equal(text.includes(header), false);
      assert.match(text, /\[redacted\]/);
      const publicConfig = JSON.stringify(serializeRegistryProviderConfig(options.providerConfig));
      assert.equal(publicConfig.includes(apiKey), false);
      assert.equal(publicConfig.includes(header), false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("stream error recording uses the resolved request's private credential redactor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-model-stream-redaction-"));
  const secret = "synthetic-stream-key";
  const options = fixture();
  try {
    const bound = new AiSdkModelExecution({ env: {} }).bindModel({
      providerId: options.providerId, modelId: options.modelId, providerConfig: options.providerConfig,
      supportsJsonSchemaOutput: false,
      optionSpecs: { maxOutputTokens: { map: "{}" }, reasoningLevel: { map: "{}" } },
    });
    const resolved = bound.resolveRequest({ options: { maxOutputTokens: 64, reasoningLevel: "off" }, requestAuth: { apiKey: secret } });
    await recordStreamTextDebug({
      attempt: 1, debugDir: directory, error: new Error(`Stream echoed ${secret}`), isDev: false,
      modelIoFullRetentionEnabled: false, normalizedToolCalls: undefined, options: {} as never,
      recordModelIO: true, request: { messages: [] } as never, requestId: "synthetic-stream-request",
      resolved: { ...resolved, properties: {} } as never, startedAt: Date.now(),
    });
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const text = await readFile(join(directory, files[0]!), "utf8");
    assert.equal(text.includes(secret), false);
    assert.match(text, /\[redacted\]/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
