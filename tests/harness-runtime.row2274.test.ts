// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2274, 2276, 2278, 2280: Pi/OpenCode launch isolation, update suppression, Flint request
// sanitizer and tool guidance (specs/harness-runtime.md).
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAgentLauncherCommand,
  getAgentLauncherTarget,
  harnessDirectories,
  normalizeAgentLauncherEndpoint,
  sanitizeLocalFlintRequest,
  FLINT_TOOL_GUIDANCE_NOTE,
} from "../packages/shared/src/agent-launchers.ts";
import { prepareHarnessRuntime } from "../packages/services/src/agent-launchers/agentLauncherHarnessFiles.ts";

const endpoint = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:11500/v1", protocol: "openai-chat" }, () => true);

test("2274: a Pi launch skips the harness version check", () => {
  const command = buildAgentLauncherCommand({ target: getAgentLauncherTarget("pi")!, endpoint, model: "flint", mode: "launch" });
  assert.equal(command.env.PI_SKIP_VERSION_CHECK, "1");
  assert.equal(command.env.PI_OFFLINE, "1");
});

test("2276: Pi and OpenCode keep config, sessions and database in Orvlet-owned folders", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-harness-"));
  const home = await mkdtemp(join(tmpdir(), "orvlet-home-"));
  try {
    for (const id of ["pi", "opencode"] as const) {
      const runtime = await prepareHarnessRuntime({ base, targetId: id, endpoint, model: "flint" });
      const command = buildAgentLauncherCommand({
        target: getAgentLauncherTarget(id)!, endpoint, model: "flint", mode: "launch",
        harnessDirs: runtime.dirs, maxTokens: runtime.maxTokens, ...(runtime.guidancePath ? { guidancePath: runtime.guidancePath } : {}),
      });
      const owned = harnessDirectories(base, id);
      const values = Object.values(command.env).filter((value) => value.startsWith("/"));
      assert.ok(values.length > 0);
      for (const value of values) assert.ok(value.startsWith(owned.root), `${id}: ${value} is outside ${owned.root}`);
      if (id === "pi") assert.equal(command.env.PI_CODING_AGENT_DIR, owned.config);
      else assert.equal(command.env.XDG_DATA_HOME, owned.data);
    }
    assert.deepEqual(await readdir(home), [], "the user's home was not written");
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test("2278: the Pi folder declares the Flint request compatibility and keeps the key out of the file", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-harness-"));
  try {
    const runtime = await prepareHarnessRuntime({ base, targetId: "pi", endpoint, model: "flint", apiKey: "sk-secret" });
    const text = await readFile(join(runtime.dirs.config, "models.json"), "utf8");
    assert.ok(!text.includes("sk-secret"));
    const model = JSON.parse(text).providers["orvlet-local"]?.models?.[0] ?? Object.values(JSON.parse(text).providers as Record<string, { models: Record<string, unknown>[] }>)[0]!.models[0]!;
    assert.deepEqual(model.compat, { maxTokensField: "max_tokens", supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, supportsStrictMode: false });
    assert.equal(runtime.env.ORVLET_PI_API_KEY, "sk-secret");
    // Pi expands "$NAME" apiKey values from its environment; the bare name would be sent as the literal key.
    const provider = Object.values(JSON.parse(text).providers as Record<string, { apiKey: string }>)[0]!;
    assert.equal(provider.apiKey, "$ORVLET_PI_API_KEY");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("2278: the sanitizer removes sampling and hosted fields and pins max_tokens", () => {
  const out = sanitizeLocalFlintRequest(
    {
      model: "flint", max_completion_tokens: 99, temperature: 0.7, top_p: 0.9, top_k: 40, store: true, reasoning_effort: "high",
      messages: [{ role: "developer", content: "x" }, { role: "user", content: "y" }],
      tools: [{ type: "function", function: { name: "t", strict: true, parameters: {} } }],
    },
    8192,
  );
  for (const key of ["max_completion_tokens", "temperature", "top_p", "top_k", "store", "reasoning_effort"]) assert.ok(!(key in out), key);
  assert.equal(out.max_tokens, 8192);
  assert.equal((out.messages as { role: string }[])[0]!.role, "system");
  assert.equal(((out.tools as { function: { strict: boolean } }[])[0]!).function.strict, false);
});

test("2278: the sanitizer drops synonym and long-form variants of each dropped field class", () => {
  const out = sanitizeLocalFlintRequest(
    {
      model: "flint",
      // Token-limit synonyms: only the pinned max_tokens may survive.
      max_output_tokens: 111, maxCompletionTokens: 222, maxOutputTokens: 333, "max-tokens": 444, max_new_tokens: 555,
      // Sampling synonyms.
      frequency_penalty: 0.5, presence_penalty: 0.5, repetition_penalty: 1.1, repeat_penalty: 1.1,
      min_p: 0.05, logit_bias: { "42": 5 }, seed: 7, topP: 0.8, topK: 20,
      // Reasoning/thinking synonyms.
      reasoningEffort: "high", thinking: { type: "enabled", budget_tokens: 1024 }, thinkingBudget: 1024, enable_thinking: true,
      // Hosted-only fields.
      service_tier: "priority", metadata: { trace: "t1" }, user: "end-user-1", parallel_tool_calls: true,
      // Credential fields must never cross to a local provider (fixture values, not real secrets).
      api_key: "sk-FAKE-1", apiKey: "sk-FAKE-2", authorization: "Bearer FAKE-3", access_token: "FAKE-4",
      password: "FAKE-5", client_secret: "FAKE-6", refreshToken: "FAKE-7",
      passphrase: "FAKE-8", signing_key: "FAKE-9", encryptionKey: "FAKE-10", openai_api_key: "FAKE-11", bearerToken: "FAKE-12",
      messages: [{ role: "Developer", content: "x" }, { role: "user", content: "y" }],
    },
    8192,
  );
  assert.deepEqual(Object.keys(out).sort(), ["max_tokens", "messages", "model"]);
  assert.equal(out.max_tokens, 8192);
  assert.ok(!JSON.stringify(out).includes("FAKE"));
  assert.equal((out.messages as { role: string }[])[0]!.role, "system");
});

test("2278: strict mode is switched off in flat tools and response_format; benign payloads pass unchanged", () => {
  const body = {
    model: "flint", stream: true, stop: ["END"], tool_choice: "auto",
    // Local-server extensions Pi and llama.cpp actually send or honour stay.
    stream_options: { include_usage: true }, logprobs: true, n: 1, cache_prompt: true,
    messages: [{ role: "system", content: "s" }, { role: "user", content: "Say ok" }],
    tools: [
      { type: "function", function: { name: "nested", strict: true, parameters: { type: "object", properties: { strict: { type: "boolean" } } } } },
      { type: "function", name: "flat", strict: true, parameters: { type: "object" } },
      { type: "function", function: { name: "plain", parameters: { type: "object" } } },
    ],
    response_format: { type: "json_schema", json_schema: { name: "s", strict: true, schema: { type: "object", properties: { strict: { type: "boolean" } } } } },
  };
  const before = structuredClone(body);
  const out = sanitizeLocalFlintRequest(body, 8192);
  assert.deepEqual(body, before, "the input is not mutated");
  const tools = out.tools as Record<string, unknown>[];
  assert.equal((tools[0]!.function as { strict: boolean }).strict, false);
  assert.equal(tools[1]!.strict, false);
  assert.ok(!("strict" in (tools[2]!.function as object)), "no strict key is invented for a plain tool");
  // A user schema property literally named "strict" is data, not strict mode.
  const schema = ((out.response_format as { json_schema: { strict: boolean; schema: { properties: object } } }).json_schema);
  assert.equal(schema.strict, false);
  assert.deepEqual(schema.schema.properties, { strict: { type: "boolean" } });
  for (const key of ["stream", "stop", "tool_choice", "stream_options", "logprobs", "n", "cache_prompt", "messages"] as const) {
    assert.deepEqual(out[key], before[key], key);
  }
});

test("2280: an OpenCode launch on Flint carries the tool guidance as an instruction file", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-harness-"));
  try {
    const runtime = await prepareHarnessRuntime({ base, targetId: "opencode", endpoint, model: "flint" });
    const command = buildAgentLauncherCommand({
      target: getAgentLauncherTarget("opencode")!, endpoint, model: "flint", mode: "launch",
      harnessDirs: runtime.dirs, maxTokens: runtime.maxTokens, guidancePath: runtime.guidancePath!,
    });
    const config = JSON.parse(command.env.OPENCODE_CONFIG_CONTENT!);
    assert.deepEqual(config.instructions, [runtime.guidancePath]);
    const note = await readFile(runtime.guidancePath!, "utf8");
    assert.equal(note.trim(), FLINT_TOOL_GUIDANCE_NOTE);
    assert.match(note, /required/);
    assert.match(note, /never repeat/);
    assert.match(note, /only after a tool result reports success/);
    assert.equal(config.provider["orvlet-local"]?.models?.flint?.limit?.output ?? Object.values(config.provider as Record<string, { models: { flint: { limit: { output: number } } } }>)[0]!.models.flint.limit.output, 8192);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
