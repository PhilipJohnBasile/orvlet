// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnAiLabel.row3225.test.ts
// Row 3225 (specs/multi-ai-chat.md): one timeline, per-turn attribution. The turn's AI line shows the
// provider mark through the existing AgentProviderIcon path beside the same text label for every AI;
// an instance shows its integration's mark. The icon is decorative; the text is the name.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import type { AiAttribution } from "@orvlet/shared/ai-participants";
import { TurnAiLabel } from "../src/v4/TurnAiLabel.js";

const render = (ai: AiAttribution) => renderToStaticMarkup(createElement(TurnAiLabel, { ai }));

test("an external turn shows its provider icon and its label", () => {
  const html = render({ runner: "external", id: "claude-code", integration: "claude-code", title: "Claude Code", location: "agent" });
  assert.match(html, /data-testid="v4-turn-ai"/u);
  assert.match(html, /data-ai-id="claude-code"/u);
  assert.match(html, /<svg/u, "the provider mark is drawn");
  assert.match(html, /aria-hidden="true"/u, "the mark is decorative");
  assert.match(html, /Claude Code/u, "the text label stays the name");
});

test("an instance shows its integration's mark, not a fallback for its own id", () => {
  const html = render({ runner: "external", id: "claude-work", integration: "claude-code", title: "Claude (work)", location: "agent" });
  assert.match(html, /<svg/u);
  assert.doesNotMatch(html, /lucide-bot/u, "the instance id alone would fall back to the generic Bot");
  assert.match(html, /Claude \(work\)/u);
});

test("a built-in turn shows the Orvlet mark and its model", () => {
  const html = render({ runner: "orvlet", id: "orvlet", integration: "orvlet", title: "Orvlet", modelId: "qwen3-8b", location: "local" });
  assert.match(html, /Orvlet · qwen3-8b/u);
  assert.match(html, /aria-hidden="true"/u);
});

test("a turn from before attribution renders nothing", () => {
  assert.equal(renderToStaticMarkup(createElement(TurnAiLabel, { ai: undefined })), "");
});
