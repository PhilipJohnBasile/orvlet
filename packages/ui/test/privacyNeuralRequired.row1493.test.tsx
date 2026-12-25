// specs/privacy-filter.md, "Failure: don't send": the provider card offers "Don't send if names can't be
// detected" while the local lane is on, checked by default (an existing lane without the field fails
// closed), unchecking saves requireDetection: false, and saving keeps the rest of the lane.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/privacyNeuralRequired.row1493.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resolvePrivacyFilterPolicy } from "@orvlet/provider";
import {
  ProviderPrivacyFilterSection,
  nextNeuralLaneConfig,
  nextPrivacyFilterConfig,
} from "../src/settings/model-provider-section/ProviderPrivacyFilterSection.js";

const NEURAL = { enabled: true, checkpoint: "/Users/me/.orvlet/models/pii" };
const card = (neural: Record<string, unknown> | null) =>
  renderToStaticMarkup(
    <ProviderPrivacyFilterSection
      provider={{ providerId: "cloud", providerName: "Cloud", config: { api: { baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, ...(neural ? { neural } : {}) } } } } as never}
      onSave={async () => {}}
    />,
  );

const state = (html: string) =>
  /data-testid="model-provider-privacy-neural-required"[^>]*data-state="(\w+)"|data-state="(\w+)"[^>]*data-testid="model-provider-privacy-neural-required"/u.exec(html)?.slice(1).find(Boolean);
const policy = (neural: Record<string, unknown>) =>
  resolvePrivacyFilterPolicy({ baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, neural } as never }).neural?.requireDetection;

test("the setting is offered only while the local lane is on, checked by default", () => {
  const existing = card(NEURAL);
  assert.match(existing, /Don&#x27;t send if names can&#x27;t be detected/u);
  assert.equal(state(existing), "checked", "an existing lane without the field shows fail closed");
  assert.equal(state(card({ ...NEURAL, requireDetection: null })), "checked");
  assert.equal(state(card({ ...NEURAL, requireDetection: true })), "checked");
  assert.equal(state(card({ ...NEURAL, requireDetection: false })), "unchecked", "only an explicit opt-out is unchecked");
  assert.doesNotMatch(card({ ...NEURAL, enabled: false }), /model-provider-privacy-neural-required/u, "not offered while the lane is off");
  assert.doesNotMatch(card(null), /model-provider-privacy-neural-required/u);
});

test("an existing config with the lane on and no requireDetection resolves to fail closed, other fields unchanged", () => {
  const stored = { enabled: true, terms: ["Acme"], categories: ["email" as const], neural: { ...NEURAL, categories: ["person" as const], minScore: 0.7 } };
  const before = JSON.stringify(stored);
  const resolved = resolvePrivacyFilterPolicy({ baseUrl: "https://api.example.com/v1", privacyFilter: stored });
  assert.equal(resolved.neural?.requireDetection, true);
  assert.deepEqual(resolved.neural?.categories, ["person"]);
  assert.equal(resolved.neural?.minScore, 0.7);
  assert.deepEqual(resolved.terms, ["Acme"]);
  assert.equal(JSON.stringify(stored), before, "the stored config is not rewritten");
});

test("unchecking saves requireDetection: false; checking again returns to the default", () => {
  const lane = { ...NEURAL, categories: ["person" as const] };
  const off = nextNeuralLaneConfig(lane, "", { requireDetection: false });
  assert.deepEqual(off, { ...lane, requireDetection: false });
  const saved = nextPrivacyFilterConfig({ enabled: true }, { neural: off });
  assert.deepEqual(saved, { enabled: true, neural: { ...lane, requireDetection: false } });
  assert.equal(policy(saved!.neural as never), false);
  const on = nextNeuralLaneConfig(off, "", { requireDetection: null });
  assert.equal(policy(on as never), true);
  assert.equal(policy({ ...lane, enabled: true }), true, "fail closed by default");
});
