import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReplyTasteAttribution } from "../src/taste/ReplyTasteAttribution.tsx";

test("reply details use recorded sentences and IDs, with explicit empty/external/legacy distinctions", () => {
  const record = { version: 1 as const, source: "workspace-instructions" as const, instructionHash: "a".repeat(64), preferences: [{ id: "js:quotes", text: "Original single quotes." }] };
  const first = renderToStaticMarkup(<ReplyTasteAttribution attribution={record} />);
  const next = renderToStaticMarkup(<ReplyTasteAttribution attribution={{ ...record, preferences: [{ id: "js:quotes", text: "Later double quotes." }] }} />);
  assert.match(first, /Original single quotes/u); assert.doesNotMatch(first, /Later double/u); assert.match(next, /Later double quotes/u);
  assert.match(first, /data-preference-id="js:quotes"/u); assert.match(first, /a{64}/u);
  assert.match(renderToStaticMarkup(<ReplyTasteAttribution />), /not recorded/u);
  assert.match(renderToStaticMarkup(<ReplyTasteAttribution attribution={{ ...record, preferences: [] }} />), /No coding-taste preferences/u);
  assert.match(renderToStaticMarkup(<ReplyTasteAttribution attribution={{ ...record, source: "external-agent", preferences: [] }} />), /No Orvlet coding-taste instructions were sent/u);
});
