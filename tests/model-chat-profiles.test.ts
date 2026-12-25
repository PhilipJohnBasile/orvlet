import assert from "node:assert/strict";
import { test } from "node:test";
import { chatProfileFor, samplingFor, stopSequencesFor } from "../packages/shared/src/model-chat-profiles.js";
import { StreamQualityGuard, optionsForSensitivity } from "../packages/shared/src/stream-quality-guard.js";

test("detects the model family from hosted model ids", () => {
  assert.equal(chatProfileFor("qwen3-coder-30b").family, "qwen");
  assert.equal(chatProfileFor("QwQ-32B").family, "qwen");
  assert.equal(chatProfileFor("deepseek-v3").family, "deepseek");
  assert.equal(chatProfileFor("kimi-k2").family, "kimi");
  assert.equal(chatProfileFor("MiniMax-M2").family, "minimax");
  assert.equal(chatProfileFor("claude-sonnet-4").family, "claude");
  assert.equal(chatProfileFor("gpt-5.3").family, "gpt");
  assert.equal(chatProfileFor("chatgpt-4o-latest").family, "gpt");
  assert.equal(chatProfileFor("o3").family, "gpt");
  assert.equal(chatProfileFor("openai/o4-mini").family, "gpt");
  assert.equal(chatProfileFor("gemini-3-flash").family, "gemini");
  assert.equal(chatProfileFor("grok-4").family, "grok");
  assert.equal(chatProfileFor("apple-foundation-model").family, "apple");
  assert.equal(chatProfileFor("some-unknown-model").family, "unknown");
});

test("detects the family from local runtime ids (Ollama, LM Studio, MLX, GGUF)", () => {
  const cases: Array<[string, string]> = [
    ["qwen3:8b", "qwen"],
    ["qwen/qwen3-coder-30b", "qwen"],
    ["mlx-community/Qwen3-8B-4bit", "qwen"],
    ["unsloth_Qwen3-8B-Q4_K_M.gguf", "qwen"],
    ["Qwen2.5-7B-Instruct-GPTQ-Int4", "qwen"],
    ["llama3.2:1b", "llama"],
    ["Llama-3.2-1B-Instruct-Q4_K_M.gguf", "llama"],
    ["codellama:7b", "llama"],
    ["TheBloke/Llama-2-7B-GPTQ", "llama"],
    ["ollama/llama3.1", "llama"],
    ["gemma3:27b", "gemma"],
    ["google/gemma-3-12b", "gemma"],
    ["mistral-small3.2", "mistral"],
    ["devstral", "mistral"],
    ["mistralai/Devstral-Small-2507", "mistral"],
    ["codestral:22b", "mistral"],
    ["magistral:24b", "mistral"],
    ["deepseek-r1:14b", "deepseek"],
    ["DeepSeek-R1-Distill-Qwen-32B", "deepseek"],
    ["deepseek-r1-distill-llama-70b", "deepseek"],
  ];
  for (const [id, family] of cases) {
    assert.equal(chatProfileFor(id).family, family, id);
  }
});

test("gpt-oss is an open-weight family and keeps the repetition guard", () => {
  for (const id of ["gpt-oss:20b", "openai/gpt-oss-20b", "gpt-oss-120b", "gpt-oss-20b-MXFP4.gguf"]) {
    const profile = chatProfileFor(id);
    assert.equal(profile.family, "gpt-oss", id);
    assert.notEqual(profile.repetitionSensitivity, "off", id);
  }
  assert.equal(chatProfileFor("gemma3:4b").repetitionSensitivity, "normal");
});

test("a 'flash' suffix does not imply Gemini", () => {
  for (const id of ["mimo-v2.5-flash", "qwen3.8-flash", "deepseek-v4.1-flash", "glm-4.7-flash"]) {
    assert.notEqual(chatProfileFor(id).family, "gemini", id);
  }
  assert.equal(chatProfileFor("mimo-v2.5-flash").family, "unknown");
  assert.equal(chatProfileFor("qwen3.8-flash").family, "qwen");
  assert.equal(chatProfileFor("deepseek-v4.1-flash").family, "deepseek");
});

test("no vendor-specific GLM profile remains; GLM ids use the neutral profile", () => {
  for (const id of ["glm-5.3-flash", "chatglm-4", "GLM-4.6"]) {
    const profile = chatProfileFor(id);
    assert.equal(profile.family, "unknown", id);
    assert.equal(profile.defaultTemperature, null, id);
    assert.deepEqual(stopSequencesFor(profile, null), [], id);
  }
});

test("substrings of other words do not select a family", () => {
  assert.equal(chatProfileFor("falcon3-7b").family, "unknown");
  assert.equal(chatProfileFor("phi4-mini").family, "unknown");
  assert.equal(chatProfileFor("granite3.3:8b").family, "unknown");
});

test("per-family defaults differ where the families differ", () => {
  const qwen = chatProfileFor("qwen3");
  const deepseek = chatProfileFor("deepseek-v3");
  const claude = chatProfileFor("claude-sonnet");
  assert.notEqual(deepseek.defaultTemperature, qwen.defaultTemperature);
  assert.equal(deepseek.repetitionSensitivity, "normal");
  assert.equal(qwen.repetitionSensitivity, "strict");
  assert.equal(claude.repetitionSensitivity, "off");
});

test("no family injects stop sequences; servers stop on the end-of-turn token themselves", () => {
  for (const id of ["qwen3:8b", "llama3.2:1b", "gpt-oss:20b", "claude-sonnet-4", "some-unknown-model"]) {
    assert.deepEqual(stopSequencesFor(chatProfileFor(id), null), [], id);
    assert.deepEqual(stopSequencesFor(chatProfileFor(id), []), [], id);
  }
});

test("caller preferences always win over family defaults", () => {
  const qwen = chatProfileFor("qwen3");
  assert.deepEqual(samplingFor(qwen, { temperature: 0.1, topP: 0.5 }), { temperature: 0.1, topP: 0.5 });
  assert.deepEqual(stopSequencesFor(qwen, ["<stop>"]), ["<stop>"]);
});

function fires(chunks: readonly string[], options = {}): boolean {
  const guard = new StreamQualityGuard(options);
  for (const chunk of chunks) {
    if (guard.observe(chunk).looping) return true;
  }
  return false;
}

test("ordinary prose never trips the guard", () => {
  const prose = "It was a long day and the work was hard but the result was good and the team was happy with it.";
  assert.equal(fires([prose]), false);
  assert.equal(fires(prose.split(" ")), false);
  assert.equal(fires(prose.split("")), false);
});

test("emphasis and short lists are not loops", () => {
  assert.equal(fires(["This is very very good."]), false);
  assert.equal(fires([Array(3).fill("yes").join(" ")]), false);
  assert.equal(fires([Array.from({ length: 30 }, (_, i) => i + 1).map((n) => `Item ${n}`).join(" ")]), false);
});

test("real loops fire however they are chunked", () => {
  const banana = Array(40).fill("banana");
  assert.equal(fires(banana), true, "banana loop, word at a time");
  assert.equal(fires([banana.join(" ")]), true, "banana loop, one chunk");
  assert.equal(fires(banana.join(" ").split("")), true, "banana loop, character at a time");

  const sky = Array(12).fill("the sky is blue. ");
  assert.equal(fires([sky.join("")]), true, "sentence loop");

  const staircase = "GOGOAL-GOAL-VERGOAL-VERIFIEDGOAL-VERIFIED-GOAL-VERIFIED-7GOAL-VERIFIED-7GOAL-VERIFIED-7";
  assert.equal(fires([staircase]), true, "short staircase loop");
});

test("noisy and glued repetition fires", () => {
  // Spacing and case drift between repeats: the failures observed in the app.
  const noisy = ("The command executed successfully, producing the output: ".repeat(4)).replace(
    "output: The",
    "output:The",
  );
  assert.equal(fires([noisy]), true, "glued phrase loop");
  assert.equal(fires(noisy.split(" ")), true, "glued phrase loop, word at a time");

  const withFragments =
    "The command executed successfully, outputting CLE".repeat(3) +
    "The command executed successfully, outputting CLEANThe command executed successfully, outputting CLEANCHECK";
  assert.equal(fires([withFragments]), true, "phrase loop with interleaved fragments");
});

test("sensitivity scales how readily the guard cuts", () => {
  assert.equal(optionsForSensitivity("off"), null);
  const strict = optionsForSensitivity("strict")!;
  const normal = optionsForSensitivity("normal")!;
  assert.ok((strict.repeatLimit ?? 9) < (normal.repeatLimit ?? 0));
  // 40 words with 15 distinct: a vocabulary ratio of 0.375 sits between the strict threshold
  // (0.4) and the normal one (1/3), so only the strict profile cuts it.
  const distinct = Array.from({ length: 15 }, (_, index) => `w${index}`);
  const marginal = [...distinct, ...distinct, ...distinct.slice(0, 10)].join(" ");
  assert.equal(fires([marginal], strict), true);
  assert.equal(fires([marginal], normal), false);
});
