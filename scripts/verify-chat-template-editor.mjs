#!/usr/bin/env node
// Native, isolated acceptance for specs/model-chat-template-editor.md. No user settings are read.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  helperAcceptance,
  wireAcceptance,
  thinkingAcceptance,
} from "./fixtures/chat-template-smoke-helpers.mjs";

const binary = resolve(
  process.argv[2] ?? "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine",
);
const fixture = "/private/tmp/orvlet-parity-fixtures";
const directory = await mkdtemp(join(tmpdir(), "orvlet-chat-template-smoke-"));
const token = randomBytes(32).toString("hex");
const options = {
  home: "/nonexistent",
  libraryFolders: [{ id: "template-mlx", path: join(fixture, "library-a/qwen3-0.6b-mlx") }],
  modelsDirectory: join(fixture, "gguf"),
  stateDirectory: directory,
  idleUnloadSeconds: 0,
  promptReuse: true,
};
const evidence = { directory, binary, cases: [], assertions: [] };
const originalReceipt = JSON.parse(
  await readFile(join(fixture, "mlx-fixture-receipt.json"), "utf8"),
);
const ggufPath = join(fixture, "gguf/qwen3-0.6b/Qwen3-0.6B-Q8_0.gguf");
const ggufBefore = createHash("sha256")
  .update(await readFile(ggufPath))
  .digest("hex");
let child,
  endpoint,
  pending = new Map(),
  tail = "",
  stderr = "";

async function start() {
  child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  tail = "";
  const ready = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error("Engine ready timed out")), 30_000);
    child.stdout.on("data", (chunk) => {
      tail += chunk;
      for (;;) {
        const end = tail.indexOf("\n");
        if (end < 0) break;
        const line = tail.slice(0, end);
        tail = tail.slice(end + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          reject(new Error("Non-JSON engine output"));
          continue;
        }
        if (message.type === "ready") {
          endpoint = `http://127.0.0.1:${message.port}`;
          clearTimeout(timeout);
          resolveReady(message);
        }
        if (message.type === "response") {
          const entry = pending.get(message.id);
          if (entry) {
            pending.delete(message.id);
            clearTimeout(entry.timer);
            if (message.ok) entry.resolve(message.result);
            else entry.reject(new Error(message.error?.message ?? JSON.stringify(message.error)));
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-64_000);
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      const error = new Error(`Engine exited ${code}/${signal}`);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      pending.clear();
      reject(error);
    });
  });
  child.stdin.write(JSON.stringify({ type: "hello", protocol: 1, token, options }) + "\n");
  return await ready;
}
function command(method, params = {}, timeout = 120_000) {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, timeout);
    pending.set(id, { resolve: resolveReply, reject, timer });
    child.stdin.write(JSON.stringify({ type: "request", id, method, params }) + "\n");
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const current = child;
  const exited = new Promise((resolveExit) => current.once("exit", resolveExit));
  current.stdin.end();
  const timeout = setTimeout(() => current.kill("SIGKILL"), 5_000);
  await exited;
  clearTimeout(timeout);
}
async function post(path, body) {
  const response = await fetch(endpoint + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  return { status: response.status, value: await response.json() };
}
const editFor = (view, source) => ({
  expectedRevision: view.revision,
  baseFingerprint: view.baseFingerprint,
  overrides: { default: source },
});
const tool = {
  type: "function",
  function: {
    name: "template_probe",
    description: "Return a supplied value.",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
  },
};
const watchdog = setTimeout(() => {
  child?.kill("SIGKILL");
}, 10 * 60_000);
try {
  evidence.engine = await start();
  const models = await command("listModels", { refresh: true });
  const selected = [
    models.find((model) => model.format === "mlx" && model.id === "library/template-mlx/_root"),
    models.find((model) => model.format === "gguf" && model.id.includes("Qwen3-0.6B")),
  ];
  assert.ok(selected.every(Boolean), "both isolated MLX and GGUF fixtures must be discovered");
  for (const model of selected) {
    console.log(`Native template acceptance: ${model.format} ${model.id}`);
    let view = await command("chatTemplate", { model: model.id });
    const source = view.installed.default;
    assert.ok(source);
    (evidence.mixedEffectiveSources ??= []).push(
      await helperAcceptance({ binary, modelPath: model.path, format: model.format, source }),
    );
    await command("load", { model: model.id, contextTokens: 4096 }, 5 * 60_000);
    const messages = [{ role: "user", content: "Say hello briefly." }];
    const baseline = await post("/apply-template", { model: model.id, messages });
    assert.equal(baseline.status, 200);
    if (model.format === "mlx") {
      assert.equal(
        (
          await post("/v1/chat/completions", {
            model: model.id,
            messages,
            max_tokens: 8,
            temperature: 0,
          })
        ).status,
        200,
      );
      assert.equal((await post("/orvlet/cache/slots/template-before/save", {})).status, 200);
    }
    const override = "ORVLET_TEMPLATE_SMOKE\n" + source;
    console.log(`${model.format}: isolated preview`);
    const preview = await command("previewChatTemplate", {
      model: model.id,
      templateEdit: editFor(view, override),
    });
    assert.ok(preview.prompt.includes("ORVLET_TEMPLATE_SMOKE"));
    const oldRevision = view.revision;
    view = await command("saveChatTemplate", {
      model: model.id,
      templateEdit: editFor(view, override),
    });
    assert.equal(view.requiresReload, true);
    const pendingRender = await post("/apply-template", { model: model.id, messages });
    assert.equal(
      pendingRender.value.prompt,
      baseline.value.prompt,
      "save does not mutate an active model",
    );
    await assert.rejects(
      command("saveChatTemplate", {
        model: model.id,
        templateEdit: { ...editFor(view, override), expectedRevision: oldRevision },
      }),
      /changed|conflict/i,
    );
    view = await command("reloadChatTemplate", { model: model.id }, 5 * 60_000);
    assert.equal(view.requiresReload, false);
    if (model.format === "mlx") {
      const incompatible = await post("/orvlet/cache/slots/template-before/restore", {});
      assert.ok(incompatible.status >= 400, "a cache from the prior template must be refused");
      evidence.assertions.push("MLX saved cache refuses changed template identity");
    }
    const applied = await post("/apply-template", { model: model.id, messages });
    assert.equal(applied.status, 200);
    assert.ok(applied.value.prompt.includes("ORVLET_TEMPLATE_SMOKE"));
    const generated = await post("/v1/chat/completions", {
      model: model.id,
      messages,
      max_tokens: 32,
      temperature: 0,
    });
    assert.equal(generated.status, 200);
    assert.equal(generated.value.usage.prompt_tokens, applied.value.tokens);
    await thinkingAcceptance({ post, model, messages, applied });
    evidence.assertions.push(
      `${model.format}: reasoning context and separated reasoning output preserved`,
    );
    const toolMessages = [
      { role: "user", content: "Call template_probe with value exactly ok. Use the tool now." },
    ];
    const toolBody = {
      model: model.id,
      messages: toolMessages,
      tools: [tool],
      tool_choice: "required",
    };
    const toolPrompt = await post("/apply-template", toolBody);
    console.log(`${model.format}: real tool turn`);
    const toolTurn = await post("/v1/chat/completions", {
      ...toolBody,
      max_tokens: 256,
      temperature: 0,
    });
    assert.equal(toolTurn.status, 200);
    assert.equal(toolTurn.value.usage.prompt_tokens, toolPrompt.value.tokens);
    const assistant = toolTurn.value.choices[0].message;
    assert.ok(assistant.tool_calls?.length, "the model must return an actual parsed tool call");
    for (const call of assistant.tool_calls) {
      assert.equal(call.function.name, "template_probe");
      JSON.parse(call.function.arguments);
    }
    const follow = await post("/v1/chat/completions", {
      model: model.id,
      messages: [
        ...toolMessages,
        assistant,
        ...assistant.tool_calls.map((call) => ({
          role: "tool",
          tool_call_id: call.id,
          content: "The tool returned ok. Tell the user the result briefly.",
        })),
      ],
      tools: [tool],
      tool_choice: "none",
      max_tokens: 96,
      temperature: 0,
    });
    assert.equal(follow.status, 200);
    assert.ok(follow.value.choices[0].message.content);
    await assert.rejects(
      command("saveChatTemplate", {
        model: model.id,
        templateEdit: editFor(view, "{% if %} broken"),
      }),
    );
    assert.equal((await command("chatTemplate", { model: model.id })).revision, view.revision);
    evidence.cases.push({
      model: model.id,
      format: model.format,
      previewChecks: preview.checks,
      promptTokens: applied.value.tokens,
      toolCalls: assistant.tool_calls.length,
      followUpFinish: follow.value.choices[0].finish_reason,
      revision: view.revision,
    });
    await stop();
    await start();
    const restored = await command("chatTemplate", { model: model.id });
    assert.equal(restored.revision, view.revision);
    assert.equal(restored.overrides.default, override);
    const afterRestart = await post("/apply-template", { model: model.id, messages });
    assert.ok(afterRestart.value.prompt.includes("ORVLET_TEMPLATE_SMOKE"));
    view = await command("resetChatTemplate", {
      model: model.id,
      templateEdit: {
        expectedRevision: restored.revision,
        baseFingerprint: restored.baseFingerprint,
        overrides: {},
      },
    });
    view = await command("reloadChatTemplate", { model: model.id }, 5 * 60_000);
    assert.equal(view.requiresReload, false);
    const reset = await post("/apply-template", { model: model.id, messages });
    assert.equal(reset.value.prompt, baseline.value.prompt);
    // This branch is absent from synthetic validation, so only an actual prompt activates it.
    console.log(`${model.format}: data-dependent runtime expansion`);
    const bomb =
      "{% if messages[-1]['content'] == 'TEMPLATE_RUNTIME_LIMIT' %}{% for n in range(2000000000) %}x{% endfor %}{% endif %}" +
      source;
    view = await command("saveChatTemplate", {
      model: model.id,
      templateEdit: editFor(view, bomb),
    });
    view = await command("reloadChatTemplate", { model: model.id }, 5 * 60_000);
    const started = Date.now();
    const bounded = await post("/apply-template", {
      model: model.id,
      messages: [{ role: "user", content: "TEMPLATE_RUNTIME_LIMIT" }],
    });
    assert.ok(bounded.status >= 400, "data-dependent runtime expansion must fail");
    const runtimeMilliseconds = Date.now() - started;
    evidence.cases.at(-1).runtimeLimit = {
      milliseconds: runtimeMilliseconds,
      status: bounded.status,
      error: bounded.value.error,
    };
    assert.ok(runtimeMilliseconds < 25_000, "runtime helper must terminate within its real budget");
    assert.ok(
      await command("chatTemplate", { model: model.id }),
      "engine survives bounded runtime failure",
    );
    await command("resetChatTemplate", {
      model: model.id,
      templateEdit: {
        expectedRevision: view.revision,
        baseFingerprint: view.baseFingerprint,
        overrides: {},
      },
    });
    await command("reloadChatTemplate", { model: model.id }, 5 * 60_000);
    assert.equal(
      (await post("/apply-template", { model: model.id, messages })).value.prompt,
      baseline.value.prompt,
    );
    evidence.assertions.push(
      `${model.format}: preview/save/pending/reload/token-count/tool-follow-up/invalid/stale/restart/reset/bounded-actual-runtime`,
    );
  }
  evidence.wireCompatibility = await wireAcceptance({
    endpoint,
    token,
    post,
    model: selected[0].id,
  });
  assert.equal(
    createHash("sha256")
      .update(await readFile(ggufPath))
      .digest("hex"),
    ggufBefore,
  );
  for (const file of originalReceipt.files) {
    const bytes = await readFile(join(originalReceipt.fixture, file.file));
    assert.equal(bytes.length, file.bytes);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      file.sha256,
      `MLX artifact preserved: ${file.file}`,
    );
  }
  evidence.binarySHA256 = createHash("sha256")
    .update(await readFile(binary))
    .digest("hex");
  evidence.mlxArtifactsVerified = originalReceipt.files.length;
  evidence.ggufSHA256 = ggufBefore;
  evidence.assertions.push("MLX and GGUF original bytes unchanged");
  await writeFile(join(directory, "receipt.json"), JSON.stringify(evidence, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        receipt: join(directory, "receipt.json"),
        cases: evidence.cases,
        assertions: evidence.assertions,
      },
      null,
      2,
    ),
  );
} catch (error) {
  await writeFile(
    join(directory, "failure.json"),
    JSON.stringify({ error: String(error), stderr, evidence }, null, 2),
  );
  throw error;
} finally {
  clearTimeout(watchdog);
  await stop();
}
