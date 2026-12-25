// Run with: pnpm exec tsx --test packages/ui/test/assistantCopyPicker.test.ts
// Row 1805 (specs/conversation-actions.md, "Copy picker and rich text"): the picker lists the full
// reply, each code block and each block quote; rich copies carry safe HTML next to Markdown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildCopyPickerParts,
  copyPayloadForPart,
  lastAssistantText,
  markdownToHtml,
} from "../src/v4/assistantCopyPicker.js";

const reply = [
  "# Plan",
  "",
  "Use **bold**, `code` and a [link](https://example.com/a?b=1&c=2).",
  "",
  "> Measure first.",
  "> Then change one thing.",
  "",
  "```ts",
  "const a = 1;",
  "console.log(a < 2 && b > 3);",
  "```",
  "",
  "- one",
  "- two",
  "",
  "> Second quote",
  "",
  "~~~python",
  "print('hi')",
  "~~~",
  "",
  "| a | b |",
  "| --- | --- |",
  "| 1 | 2 |",
].join("\n");

test("the picker offers the full reply, each code block and each quote in order", () => {
  const parts = buildCopyPickerParts(reply);
  assert.deepEqual(
    parts.map((part) => [part.id, part.label]),
    [
      ["reply", "Full reply"],
      ["quote-1", "Quote 1"],
      ["code-1", "Code block 1 (ts)"],
      ["quote-2", "Quote 2"],
      ["code-2", "Code block 2 (python)"],
    ],
  );
});

test("a single code block copies its content, or its fenced Markdown", () => {
  const code = buildCopyPickerParts(reply).find((part) => part.id === "code-1")!;
  assert.equal(copyPayloadForPart(code, "plain").text, "const a = 1;\nconsole.log(a < 2 && b > 3);");
  assert.equal(copyPayloadForPart(code, "markdown").text, "```ts\nconst a = 1;\nconsole.log(a < 2 && b > 3);\n```");
});

test("a single quote copies without or with its > markers, and as a quote", () => {
  const quote = buildCopyPickerParts(reply).find((part) => part.id === "quote-1")!;
  assert.equal(copyPayloadForPart(quote, "plain").text, "Measure first.\nThen change one thing.");
  assert.equal(copyPayloadForPart(quote, "markdown").text, "> Measure first.\n> Then change one thing.");
});

test("rich copy carries HTML and keeps the Markdown source as the plain flavor", () => {
  const whole = buildCopyPickerParts(reply)[0]!;
  const payload = copyPayloadForPart(whole, "rich");
  assert.equal(payload.text, reply);
  assert.ok(payload.html);
  assert.match(payload.html!, /<h1>Plan<\/h1>/);
  assert.match(payload.html!, /<strong>bold<\/strong>/);
  assert.match(payload.html!, /<code>code<\/code>/);
  assert.match(payload.html!, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2">link<\/a>/);
  assert.match(payload.html!, /<blockquote><p>Measure first\.<br>Then change one thing\.<\/p><\/blockquote>/);
  assert.match(payload.html!, /<pre><code class="language-ts">const a = 1;\nconsole\.log\(a &lt; 2 &amp;&amp; b &gt; 3\);<\/code><\/pre>/);
  assert.match(payload.html!, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(payload.html!, /<table><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td>2<\/td><\/tr><\/tbody><\/table>/);
});

test("HTML from the reply is escaped and unsafe link targets are dropped", () => {
  const html = markdownToHtml('<script>alert(1)</script> [x](javascript:alert(1)) **<img src=x onerror=y>**');
  assert.doesNotMatch(html, /<script|<img|href="javascript/i);
  assert.match(html, /&lt;script&gt;/);
});

test("an unterminated fence is still one code block and empty replies have no parts", () => {
  const parts = buildCopyPickerParts("text\n```\nopen forever");
  assert.equal(parts.find((part) => part.kind === "code")?.plain, "open forever");
  assert.deepEqual(buildCopyPickerParts("  \n"), []);
});

test("/copy picks the latest assistant message", () => {
  assert.equal(
    lastAssistantText([
      { kind: "assistantText", text: "first" },
      { kind: "userInput", text: "u" },
      { kind: "assistantText", text: "second" },
      { kind: "toolCall" },
    ]),
    "second",
  );
  assert.equal(lastAssistantText([{ kind: "userInput", text: "u" }]), null);
});

test("/copy and the copy menu are wired to the picker", () => {
  const slash = readFileSync(new URL("../src/v4/useCoreSlashCommands.ts", import.meta.url), "utf8");
  assert.match(slash, /\(model\|new\|share\|copy\|/);
  assert.match(slash, /requestCopyPicker\(sessionId\)/);
  const menu = readFileSync(new URL("../src/v4/AssistantTurnActionMenus.tsx", import.meta.url), "utf8");
  assert.match(menu, /v4-copy-\$\{rowId\}-rich/);
  assert.match(menu, /v4-copy-\$\{rowId\}-pick/);
  const pane = readFileSync(new URL("../src/v4/SessionPane.tsx", import.meta.url), "utf8");
  assert.match(pane, /\{copyPickerDialog\}/);
});
