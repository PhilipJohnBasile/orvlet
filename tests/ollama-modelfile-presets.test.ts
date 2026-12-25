import assert from "node:assert/strict";
import test from "node:test";
import {
  OLLAMA_MODELFILE_MAX_BYTES,
  parseOllamaModelfile,
  renderOllamaModelfile,
} from "../packages/ui/src/settings/local-models/ollamaModelfile.ts";

const MODEL = "library/mlx/Qwen3-0.6B";

test("imports and exports the local Modelfile preset subset without losing fields", () => {
  const imported = parseOllamaModelfile(
    `# local model preset\nFROM ${MODEL}\nPARAMETER temperature 0.7\nPARAMETER top_p 0.9\nPARAMETER top_k 40\nPARAMETER min_p 0.05\nPARAMETER repeat_penalty 1.1\nPARAMETER seed 42\nPARAMETER num_ctx 8192\nPARAMETER num_predict 512\nPARAMETER stop "<|end|>"\nPARAMETER stop "USER:"\nSYSTEM You are a helpful local assistant.\n`,
    [MODEL],
  );

  assert.ok("value" in imported);
  assert.deepEqual(imported.value, {
    model: MODEL,
    temperature: 0.7,
    topP: 0.9,
    topK: 40,
    minP: 0.05,
    repetitionPenalty: 1.1,
    seed: 42,
    contextTokens: 8192,
    maxTokens: 512,
    stopSequences: ["<|end|>", "USER:"],
    systemPrompt: "You are a helpful local assistant.",
  });

  const exported = renderOllamaModelfile(imported.value);
  assert.ok("value" in exported);
  assert.equal(
    exported.value.modelfile,
    `FROM ${MODEL}\nPARAMETER temperature 0.7\nPARAMETER top_p 0.9\nPARAMETER top_k 40\nPARAMETER min_p 0.05\nPARAMETER repeat_penalty 1.1\nPARAMETER seed 42\nPARAMETER num_ctx 8192\nPARAMETER num_predict 512\nPARAMETER stop "<|end|>"\nPARAMETER stop "USER:"\nSYSTEM "You are a helpful local assistant."\n`,
  );
  assert.equal(
    exported.value.parameters,
    `temperature 0.7\ntop_p 0.9\ntop_k 40\nmin_p 0.05\nrepeat_penalty 1.1\nseed 42\nnum_ctx 8192\nnum_predict 512\nstop "<|end|>"\nstop "USER:"`,
  );
});

test("preserves multiline system text and stops through the canonical triple-quoted form", () => {
  const prompt = 'First line\nKeep # comments and "quotes" as prompt text.\nLast line';
  const rendered = renderOllamaModelfile({
    model: MODEL,
    systemPrompt: prompt,
    stopSequences: [" end "],
  });
  assert.ok("value" in rendered);
  assert.equal(
    rendered.value.modelfile,
    `FROM ${MODEL}\nPARAMETER stop """ end """\nSYSTEM """${prompt}"""\n`,
  );
  const parsed = parseOllamaModelfile(rendered.value.modelfile, [MODEL]);
  assert.ok("value" in parsed);
  assert.equal(parsed.value.systemPrompt, prompt);
  assert.deepEqual(parsed.value.stopSequences, [" end "]);
});

test("resolves FROM locally and rejects unsupported or ambiguous instructions", () => {
  const remote = parseOllamaModelfile("FROM https://example.invalid/model", [MODEL]);
  assert.ok("error" in remote);
  assert.match(remote.error, /not a chat model available/u);
  for (const source of [
    `FROM ${MODEL}\nTEMPLATE """{{ .Prompt }}"""`,
    `FROM ${MODEL}\nPARAMETER repeat_last_n 32`,
    `FROM ${MODEL}\nFROM ${MODEL}`,
    `FROM ${MODEL}\nPARAMETER temperature 0.5\nPARAMETER temperature 0.7`,
    `FROM ${MODEL}\nSYSTEM first\nSYSTEM second`,
  ]) {
    const result = parseOllamaModelfile(source, [MODEL]);
    assert.ok("error" in result, source);
  }
});

test("rejects invalid values, unclosed quotes, oversized files and unexportable prompt delimiters", () => {
  for (const source of [
    `FROM ${MODEL}\nPARAMETER temperature NaN`,
    `FROM ${MODEL}\nPARAMETER temperature 3`,
    `FROM ${MODEL}\nPARAMETER num_ctx 128`,
    `FROM ${MODEL}\nPARAMETER stop "unfinished`,
    `FROM ${MODEL}\nPARAMETER stop ""`,
  ]) {
    assert.ok("error" in parseOllamaModelfile(source, [MODEL]), source);
  }
  assert.ok(
    "error" in
      parseOllamaModelfile(`FROM ${MODEL}\n${"#".repeat(OLLAMA_MODELFILE_MAX_BYTES)}`, [MODEL]),
  );
  assert.ok(
    "error" in renderOllamaModelfile({ model: MODEL, systemPrompt: 'line one\nno """ delimiter' }),
  );
});

test("rejects the triple-quote delimiter in SYSTEM values before choosing a quote format", () => {
  for (const systemPrompt of [
    'This delimiter cannot be represented: """',
    ' leading """',
    'trailing """ ',
    'first line\nsecond line """',
  ]) {
    const result = renderOllamaModelfile({ model: MODEL, systemPrompt });
    assert.ok("error" in result);
    assert.match(result.error, /triple-quote delimiter/u);
  }
});

test("rejects the triple-quote delimiter in stop values before choosing a quote format", () => {
  for (const stop of ['STOP"""', ' STOP"""', 'STOP""" ', 'STOP\n"""']) {
    const result = renderOllamaModelfile({ model: MODEL, stopSequences: [stop] });
    assert.ok("error" in result);
    assert.match(result.error, /triple-quote delimiter/u);
  }
});
