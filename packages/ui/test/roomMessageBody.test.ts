// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/roomMessageBody.test.ts
// specs/bot-rooms.md "Thread look": room messages render a safe chat subset of Markdown —
// paragraphs, lists, fenced code, inline code, bold and member @mentions; bot text is untrusted,
// so nothing becomes HTML, a link or an image.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RoomMessageBody, roomInlineTokens, roomMessageBlocks } from "../src/work-chat/RoomMessageBody.js";

test("blocks: paragraphs keep line breaks, list runs group, fenced code stays literal", () => {
  const body = [
    "Reproduced. Total ignores qty.",
    "Test added.",
    "",
    "- Fix in `cart.js`",
    "* Re-ran npm test: 2/2",
    "Not committed — ready for @reviewer.",
    "```",
    "**not bold** `not code`",
    "```",
  ].join("\n");
  assert.deepEqual(roomMessageBlocks(body), [
    { kind: "paragraph", text: "Reproduced. Total ignores qty.\nTest added." },
    { kind: "list", items: ["Fix in `cart.js`", "Re-ran npm test: 2/2"] },
    { kind: "paragraph", text: "Not committed — ready for @reviewer." },
    { kind: "code", text: "**not bold** `not code`" },
  ]);
  assert.deepEqual(roomMessageBlocks("```\nunclosed"), [{ kind: "code", text: "unclosed" }]);
});

test("inline: code first, bold, and @mentions only for room members", () => {
  assert.deepEqual(roomInlineTokens("Fix in `a**b**` is **done**, @coder and @stranger.", ["coder"]), [
    { kind: "text", text: "Fix in " },
    { kind: "code", text: "a**b**" },
    { kind: "text", text: " is " },
    { kind: "bold", text: "done" },
    { kind: "text", text: ", " },
    { kind: "mention", text: "@coder" },
    { kind: "text", text: " and @stranger." },
  ]);
  // Routing grammar: case-insensitive, but a trailing "." is part of the name (no address).
  assert.deepEqual(roomInlineTokens("ready for @Reviewer, thanks", ["reviewer"]).map((token) => token.kind), [
    "text",
    "mention",
    "text",
  ]);
  assert.deepEqual(roomInlineTokens("ready for @reviewer.", ["reviewer"]), [{ kind: "text", text: "ready for @reviewer." }]);
});

test("rendering escapes everything: no HTML, links or images from bot text", () => {
  const html = renderToStaticMarkup(
    createElement(RoomMessageBody, {
      body: '<img src=x onerror=alert(1)> [click](https://evil.example) ![i](https://evil.example/i.png) `<b>`',
      mentionNames: [],
    }),
  );
  assert.doesNotMatch(html, /<img|<a |<b>/u);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/u);
  assert.match(html, /\[click\]\(https:\/\/evil\.example\)/u);
  assert.match(html, /<code class="wc-code">&lt;b&gt;<\/code>/u);
});

test("a bot addressing the owner (@user, @owner) shows as @you; a member named so stays a member", () => {
  assert.deepEqual(roomInlineTokens("Thanks @user, over to @owner.", ["coder"]), [
    { kind: "text", text: "Thanks " },
    { kind: "mention", text: "@you" },
    { kind: "text", text: ", over to " },
    { kind: "mention", text: "@you" },
    { kind: "text", text: "." },
  ]);
  assert.deepEqual(roomInlineTokens("hi @owner", ["owner"]), [
    { kind: "text", text: "hi " },
    { kind: "mention", text: "@owner" },
  ]);
});
