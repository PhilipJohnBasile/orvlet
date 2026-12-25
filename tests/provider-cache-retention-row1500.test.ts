// Run with: pnpm exec tsx --test tests/provider-cache-retention-row1500.test.ts
// specs/provider-cache-controls.md, "Retention": the request option is mapped only onto the vendors'
// own hosts, the Anthropic TTL goes onto existing marks only, and every other endpoint gets a
// not-sent note in the card, the model editor and the request report.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProviderRequestOptionFieldsWithOutcomes,
  describeModelRequestControls,
  mapProviderRequestOptions,
  promptCacheRetentionVendor,
  type ProviderApiType,
} from "../packages/provider/src/index.ts";
import { providerConfigDataSchema } from "../packages/provider/src/config/provider-data-schema.ts";
import { requestCacheControlLines } from "../packages/ui/src/session-diagnostics/RequestCacheControls.tsx";
import { describeProviderCacheControls, providerCacheAccountChanged } from "../packages/shared/src/provider-cache-controls.ts";

const map = (apiType: ProviderApiType, baseUrl: string, retention: "standard" | "extended", source?: "aws" | "google-adc") =>
  mapProviderRequestOptions({
    apiType,
    baseUrl,
    ...(source ? { credentialSourceType: source } : {}),
    options: { promptCacheRetention: retention },
  });

test("only OpenAI's and Anthropic's own https hosts accept a retention", () => {
  assert.deepEqual(map("openai-responses", "https://api.openai.com/v1", "extended").fields, [
    { option: "promptCacheRetention", path: ["prompt_cache_retention"], value: "24h" },
  ]);
  assert.deepEqual(map("openai-chat-completions", "https://api.openai.com/v1", "standard").fields, [
    { option: "promptCacheRetention", path: ["prompt_cache_retention"], value: "in_memory" },
  ]);
  assert.deepEqual(map("anthropic-messages", "https://api.anthropic.com/v1", "extended").fields, [
    { option: "promptCacheRetention", path: ["ttl"], value: "1h", target: "anthropic-cache-marks" },
  ]);
  assert.equal(map("anthropic-messages", "https://api.anthropic.com/v1", "standard").fields[0]?.value, "5m");
  for (const [apiType, baseUrl, source] of [
    ["openai-chat-completions", "http://127.0.0.1:1234/v1"],
    ["openai-responses", "https://gateway.example/v1"],
    ["openai-responses", "http://api.openai.com/v1"],
    ["anthropic-messages", "https://api.anthropic.com/v1", "aws"],
    ["anthropic-messages", "https://bedrock-runtime.us-east-1.amazonaws.com", "aws"],
    ["anthropic-messages", "https://gateway.example/v1"],
    ["bedrock-converse", "https://bedrock-runtime.us-east-1.amazonaws.com"],
    ["openai-chat-completions", "http://127.0.0.1:0/v1"],
  ] as const) {
    const mapping = map(apiType, baseUrl, "extended", source as "aws" | undefined);
    assert.deepEqual(mapping.fields, [], `${apiType} ${baseUrl}`);
    assert.match(mapping.ignored[0]?.message ?? "", /^Not sent: only OpenAI's API \(api\.openai\.com\) and Anthropic's API \(api\.anthropic\.com\) accept a prompt cache retention; .+ here has none\.$/u);
  }
  assert.equal(promptCacheRetentionVendor("https://API.OPENAI.COM/v1"), "openai");
  assert.equal(promptCacheRetentionVendor("not a url"), undefined);
});

test("the Anthropic TTL goes onto existing marks only: applied, kept or skipped", () => {
  const [field] = map("anthropic-messages", "https://api.anthropic.com/v1", "extended").fields;
  const body = {
    system: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }, { type: "text", text: "b" }],
    tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: [{ type: "text", text: "q", cache_control: { type: "ephemeral" } }] }],
  };
  const applied = applyProviderRequestOptionFieldsWithOutcomes(body, [field!]);
  assert.equal(applied.outcomes[0]?.outcome, "applied");
  assert.equal(JSON.stringify(applied.body).match(/"ttl":"1h"/gu)?.length, 3);
  assert.equal(JSON.stringify(applied.body).match(/cache_control/gu)?.length, 3, "no mark added");
  assert.equal((applied.body.system as Array<Record<string, unknown>>)[1]!.cache_control, undefined);
  assert.notEqual(applied.body, body, "the input body is not mutated");
  assert.equal(JSON.stringify(body).includes("ttl"), false);
  const kept = applyProviderRequestOptionFieldsWithOutcomes(
    { system: [{ type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "5m" } }] },
    [field!],
  );
  assert.deepEqual(kept.outcomes[0], { field, outcome: "kept", keptValue: "5m" });
  const none = applyProviderRequestOptionFieldsWithOutcomes({ messages: [{ role: "user", content: "q" }] }, [field!]);
  assert.equal(none.outcomes[0]?.outcome, "skipped");
});

test("a 1h TTL is never written after an existing shorter mark (Anthropic needs longer TTLs first)", () => {
  // Anthropic's prompt order is tools, then system, then messages; a 1h mark after a 5m mark is refused.
  const [field] = map("anthropic-messages", "https://api.anthropic.com/v1", "extended").fields;
  const body = {
    tools: [{ name: "read", cache_control: { type: "ephemeral" } }],
    system: [
      { type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "5m" } },
      { type: "text", text: "b", cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: "q", cache_control: { type: "ephemeral" } }] }],
  };
  const result = applyProviderRequestOptionFieldsWithOutcomes(body, [field!]);
  assert.equal(result.outcomes[0]?.outcome, "applied");
  const tools = result.body.tools as Array<{ cache_control: Record<string, unknown> }>;
  const system = result.body.system as Array<{ cache_control: Record<string, unknown> }>;
  const messages = result.body.messages as Array<{ content: Array<{ cache_control: Record<string, unknown> }> }>;
  assert.equal(tools[0]!.cache_control.ttl, "1h", "a mark before the 5m mark gets 1h");
  assert.equal(system[0]!.cache_control.ttl, "5m", "the existing mark is kept");
  assert.equal(system[1]!.cache_control.ttl, undefined, "no 1h after a 5m mark");
  assert.equal(messages[0]!.content[0]!.cache_control.ttl, undefined, "no 1h after a 5m mark");
  // Every mark after an explicit shorter TTL: nothing written, the existing value is reported as kept.
  const allAfter = applyProviderRequestOptionFieldsWithOutcomes(
    {
      system: [
        { type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "5m" } },
        { type: "text", text: "b", cache_control: { type: "ephemeral" } },
      ],
    },
    [field!],
  );
  assert.deepEqual(allAfter.outcomes[0], { field, outcome: "kept", keptValue: "5m" });
  assert.equal(JSON.stringify(allAfter.body).includes('"1h"'), false);
  // Standard (5m) is the default TTL, so it can go on every unmarked mark.
  const [standard] = map("anthropic-messages", "https://api.anthropic.com/v1", "standard").fields;
  const five = applyProviderRequestOptionFieldsWithOutcomes(body, [standard!]);
  assert.equal(JSON.stringify(five.body).match(/"ttl":"5m"/gu)?.length, 4);
});

test("the provider file accepts the option and rejects unknown values", () => {
  assert.equal(providerConfigDataSchema.safeParse({ api: { requestOptions: { promptCacheRetention: "extended" } } }).success, true);
  assert.equal(providerConfigDataSchema.safeParse({ api: { requestOptions: { promptCacheRetention: "24h" } } }).success, false);
});

test("the model editor says what each endpoint is sent", () => {
  const line = (apiType: ProviderApiType, baseUrl: string) =>
    describeModelRequestControls({ apiType, baseUrl, options: { promptCacheRetention: "extended" } }).find(
      (item) => item.control === "promptCacheRetention",
    );
  assert.deepEqual(line("openai-responses", "https://api.openai.com/v1"), {
    control: "promptCacheRetention",
    label: "Prompt cache retention",
    status: "sent",
    text: "Prompt cache retention Extended. Sent: prompt_cache_retention = 24h.",
  });
  assert.equal(
    line("anthropic-messages", "https://api.anthropic.com/v1")?.text,
    "Prompt cache retention Extended. Sent when the request carries a prompt cache mark: each cache_control mark's ttl = 1h.",
  );
  assert.equal(line("openai-chat-completions", "http://127.0.0.1:9/v1")?.status, "not-sent");
});

test("the dialog and timeline lines name what was sent and what is unknown", () => {
  const controls = {
    surface: "other" as const,
    partition: { state: "sent" as const, carrier: "prompt_cache_key" as const, fingerprint: "0123456789ab" },
    breakpoints: { state: "sent_unverified" as const, count: 2, ttls: ["default"] },
    retention: { state: "not_sent" as const, message: "Not sent: reason." },
    warming: "unavailable" as const,
    appendOnlyUpdates: "not_wired" as const,
  };
  assert.equal(
    describeProviderCacheControls(controls),
    "Sent: partition key (0123456789ab) · 2 cache breakpoints (default). Whether this endpoint honors the breakpoints is unknown. Not sent: reason.",
  );
  assert.deepEqual(
    requestCacheControlLines(controls).map((line) => line.text),
    [
      "Sent to an endpoint with no documented cache controls.",
      "Partition key: sent as prompt_cache_key (fingerprint 0123456789ab).",
      "Cache breakpoints: 2, TTL default. Whether this endpoint honors them is unknown.",
      "Retention: Not sent: reason.",
      "Warming: unavailable.",
      "Append-only configuration updates: not wired in Orvlet.",
    ],
  );
});

test("the dialog and the timeline line name the account scope and the desktop Warm action", () => {
  const controls = {
    surface: "orvlet-engine" as const,
    partition: { state: "sent" as const, carrier: "prompt_cache_key" as const, fingerprint: "0123456789ab" },
    breakpoints: { state: "not_applicable" as const, count: 0, ttls: [] },
    retention: { state: "not_requested" as const },
    warming: "available" as const,
    appendOnlyUpdates: "not_wired" as const,
    account: { providerId: "openai", credentialRef: "provider:00000000-0000-4000-8000-00000000000a", keyPool: true as const },
  };
  assert.equal(
    describeProviderCacheControls(controls),
    "Sent: partition key (0123456789ab). Account: provider openai, credential provider:00000000-0000-4000-8000-00000000000a; a key pool may re-send with another key.",
  );
  const lines = requestCacheControlLines(controls);
  assert.equal(
    lines.find((line) => line.kind === "account")?.text,
    "Account: provider openai, credential provider:00000000-0000-4000-8000-00000000000a; a key pool may re-send with another key.",
  );
  assert.equal(
    lines.find((line) => line.kind === "warming")?.text,
    "Warming: available for this task's engine partition (Warm cache in Developer tools, /warm-cache in the CLI).",
  );
  assert.equal(
    describeProviderCacheControls({ ...controls, account: { providerId: "orvlet-engine" } }).endsWith("Account: provider orvlet-engine, no saved credential."),
    true,
  );
  assert.equal(providerCacheAccountChanged({ providerId: "a" }, { providerId: "a" }), false);
  assert.equal(providerCacheAccountChanged({ providerId: "a", credentialRef: "x" }, { providerId: "a", credentialRef: "y" }), true);
  assert.equal(providerCacheAccountChanged({ providerId: "a" }, { providerId: "b" }), true);
  assert.equal(providerCacheAccountChanged(undefined, { providerId: "b" }), false, "unknown is not a change");
});
