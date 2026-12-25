import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildChatCompletionPrompt,
  detectFimFormat,
  detectTabToJump,
  fimStopTokens,
  formatFimPrompt,
  shapeCompletion,
} from "../packages/shared/src/inlineCompletions.js";

// The pure helpers of the editor's AI completions (specs/inline-tab-completion.md).
// DeepSeek's tokens are built from code points so the source stays ASCII.
const bar = `<${String.fromCodePoint(0xff5c)}`;
const barEnd = `${String.fromCodePoint(0xff5c)}>`;
const eighth = String.fromCodePoint(0x2581);

describe("inline completion helpers", () => {
  it("formats FIM prompts with each family's special tokens", () => {
    const prefix = "function hello() { return ";
    const suffix = "; }";

    assert.strictEqual(
      formatFimPrompt(prefix, suffix, "deepseek"),
      `${bar}fim${eighth}begin${barEnd}function hello() { return ${bar}fim${eighth}hole${barEnd}; }${bar}fim${eighth}end${barEnd}`,
    );
    assert.strictEqual(
      formatFimPrompt(prefix, suffix, "qwen"),
      "<|fim_prefix|>function hello() { return <|fim_suffix|>; }<|fim_middle|>",
    );
    assert.strictEqual(
      formatFimPrompt(prefix, suffix, "starcoder"),
      "<fim_prefix>function hello() { return <fim_suffix>; }<fim_middle>",
    );
  });

  it("detects Tab-to-Jump opportunities through closing delimiters", () => {
    assert.deepStrictEqual(detectTabToJump(");"), { canJump: true, jumpChar: ")", jumpDistance: 1 });
    assert.deepStrictEqual(detectTabToJump("]"), { canJump: true, jumpChar: "]", jumpDistance: 1 });
    assert.deepStrictEqual(detectTabToJump(" + 2;"), { canJump: false, jumpChar: "", jumpDistance: 0 });
    assert.deepStrictEqual(detectTabToJump(""), { canJump: false, jumpChar: "", jumpDistance: 0 });
  });

  it("detects the FIM family from model ids and lists its stop tokens", () => {
    assert.equal(detectFimFormat("Qwen2.5-Coder-1.5B-Instruct-GGUF"), "qwen");
    assert.equal(detectFimFormat("philipjohnbasile/Wisp-2-0.8B-MLX-8bit"), "qwen");
    assert.equal(detectFimFormat("orvlet/philipjohnbasile--WISP-2-0.8B-MLX-8bit"), "qwen");
    assert.equal(detectFimFormat("wisper-2"), null);
    assert.equal(detectFimFormat("deepseek-coder-6.7b-base"), "deepseek");
    assert.equal(detectFimFormat("bigcode/starcoder2-3b"), "starcoder");
    assert.equal(detectFimFormat("llama-3.1-8b-instruct"), null);
    // Mounted library folder prefixes must not hijack unrelated models' FIM families.
    assert.equal(detectFimFormat("library/wisp-models-1a2b3c4d/bigcode/starcoder2-3b"), "starcoder");
    assert.equal(detectFimFormat("library/wisp-1a2b3c4d/deepseek-coder"), "deepseek");
    assert.equal(detectFimFormat("library/wisp-1a2b3c4d/llama-3.1-8b-instruct"), null);
    // UUID-mounted or root-mounted Nonian Scale Engine models use repository/path metadata.
    assert.equal(
      detectFimFormat("library/550e8400-e29b-41d4-a716-446655440000/editor", { repository: "Nonian-1.0/editor" }),
      "qwen",
    );
    assert.equal(
      detectFimFormat("library/editor-1a2b3c4d/_root", { path: "/models/Nonian-1.0/editor" }),
      "qwen",
    );
    // Root-mounted folders for Qwen/Wisp/DeepSeek/StarCoder also resolve from path basename without parent hijack.
    assert.equal(detectFimFormat("library/abc/_root", { path: "/m/Qwen2.5-Coder-1.5B" }), "qwen");
    assert.equal(detectFimFormat("library/abc/_root", { path: "/m/Wisp-2.1-1.5B-Pro-MLX" }), "qwen");
    assert.equal(detectFimFormat("library/abc/_root", { path: "/m/deepseek-coder-6.7b" }), "deepseek");
    assert.equal(
      detectFimFormat("library/wisp-models/llama-3.1-8b-instruct", { path: "/m/wisp-models/llama-3.1-8b-instruct" }),
      null,
    );
    assert.ok(fimStopTokens("qwen").includes("<|fim_prefix|>"));
    assert.ok(fimStopTokens("starcoder").includes("<fim_middle>"));
    assert.ok(fimStopTokens("deepseek").some((token) => token.includes("end")));
  });

  it("builds the chat instruction with only the file name, language and the text around the cursor", () => {
    const prompt = buildChatCompletionPrompt({ fileName: "a.py", languageId: "python", prefix: "def f():\n    ", suffix: "\n", multiline: false, maxLines: 8 });
    assert.match(prompt, /File: a\.py \(python\)/u);
    assert.match(prompt, /Complete the current line only\./u);
    assert.ok(prompt.includes("def f():\n    <|cursor|>\n"));
  });

  it("shapes a model answer into ghost text", () => {
    const base = { indentUnit: "  ", multiline: true, maxLines: 8 };
    // A code fence and an echo of the line before the cursor are removed.
    assert.equal(shapeCompletion("```js\nconst x = 1;\n```", { ...base, prefix: "const x", suffix: "" }), " = 1;");
    // The part that repeats the text after the cursor is cut.
    assert.equal(shapeCompletion("a + b);", { ...base, prefix: "sum(", suffix: ");\n" }), "a + b");
    assert.equal(shapeCompletion(");", { ...base, prefix: "sum(", suffix: ");" }), "");
    // Continuation lines are re-based under the cursor's line and use the file's indent unit.
    assert.equal(
      shapeCompletion("if (ok) {\n\treturn 1;\n}", { ...base, indentUnit: "  ", prefix: "function f() {\n  ", suffix: "\n" }),
      "if (ok) {\n    return 1;\n  }",
    );
    // A line indented less than the cursor's line ends the suggestion; so does the line limit.
    assert.equal(shapeCompletion("x();\n    y();\n  z();", { ...base, prefix: "    ", suffix: "" }), "x();\n    y();");
    assert.equal(shapeCompletion("a\nb\nc", { ...base, maxLines: 2, prefix: "", suffix: "" }), "a\nb");
    assert.equal(shapeCompletion("a\nb", { ...base, multiline: false, prefix: "", suffix: "" }), "a");
    // A line that repeats the next line of the file ends it.
    assert.equal(shapeCompletion("one();\ntwo();\nreturn done;", { ...base, prefix: "", suffix: "\nreturn done;\n" }), "one();\ntwo();");
    assert.equal(shapeCompletion("  \n\n", { ...base, prefix: "x", suffix: "" }), "");
  });
});

it("bounds Qwen repo sections including headers and leaves other FIM prompts byte-identical", () => {
  const context = { activeFile: "main.ts", files: [
    { name: "first.ts", text: "const first = 1;" }, { name: "second.ts", text: "const second = 2;" },
    { name: "third.ts", text: "excluded" },
  ] };
  assert.equal(formatFimPrompt("p", "s", "qwen", context),
    "<|repo_name|>workspace\n<|file_sep|>first.ts\nconst first = 1;\n<|file_sep|>second.ts\nconst second = 2;\n<|file_sep|>main.ts\n<|fim_prefix|>p<|fim_suffix|>s<|fim_middle|>");
  const bare = formatFimPrompt("p", "s", "qwen");
  for (const format of ["starcoder", "deepseek"] as const)
    assert.equal(formatFimPrompt("p", "s", format, context), formatFimPrompt("p", "s", format));
  const huge = { ...context, files: [{ name: "long.ts", text: "x".repeat(3000) }] };
  assert.equal(formatFimPrompt("p", "s", "qwen", huge).length - bare.length, 1536);
  assert.equal(formatFimPrompt("p", "s", "qwen", { ...context, files: [{ name: "x.ts", text: "<|fim_suffix|>" }] }), bare);
});

it("neutralizes untrusted cursor delimiters before inserting the raw template", () => {
  for (const [family, marker] of [
    ["qwen", "<|fim_middle|>"], ["starcoder", "<fim_suffix>"], ["deepseek", "<｜fim▁end｜>"],
  ] as const) {
    const prompt = formatFimPrompt(marker, marker, family);
    assert.equal(prompt.split(marker).length, 2, family);
    assert.equal(prompt.split("< " + marker.slice(1)).length, 3, family);
  }
});
