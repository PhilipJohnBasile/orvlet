// specs/privacy-filter.md, "Neural detection": the provider card offers the optional local lane
// (folder, categories) inside an enabled privacy filter, saving keeps it, and a turn whose lane could
// not run shows a warning shield even when nothing was redacted.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/privacyNeuralLane.row1493.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeTurnPrivacy, TurnPrivacyShield } from "../src/v4/TurnPrivacyShield.js";
import { ProviderPrivacyFilterSection, nextPrivacyFilterConfig } from "../src/settings/model-provider-section/ProviderPrivacyFilterSection.js";

const NEURAL = { enabled: true, checkpoint: "/Users/me/.orvlet/models/pii", categories: ["person", "id_number"] as const };

test("saving another privacy filter field keeps the neural lane", () => {
  const next = nextPrivacyFilterConfig({ enabled: true, neural: { ...NEURAL, categories: [...NEURAL.categories] } }, { terms: ["Acme"] });
  assert.deepEqual(next, { enabled: true, terms: ["Acme"], neural: { ...NEURAL, categories: ["person", "id_number"] } });
  assert.equal(nextPrivacyFilterConfig({ enabled: false }, {}), null);
  assert.ok(nextPrivacyFilterConfig({ enabled: false }, { neural: { enabled: false, checkpoint: "/m" } }), "a saved folder is kept while the lane is off");
});

test("the provider card offers the local lane with its folder and categories", () => {
  const provider = {
    providerId: "cloud",
    providerName: "Cloud",
    config: { api: { baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, neural: { ...NEURAL, categories: [...NEURAL.categories] } } } },
  } as never;
  const html = renderToStaticMarkup(<ProviderPrivacyFilterSection provider={provider} onSave={async () => {}} />);
  assert.match(html, /data-testid="model-provider-privacy-neural"/u);
  assert.match(html, /Also detect names, places and other identifiers with a local model/u);
  assert.match(html, /value="\/Users\/me\/\.orvlet\/models\/pii"/u);
  assert.match(html, /model-provider-privacy-neural-category-person/u);
  assert.match(html, /Other ID numbers/u);
  const off = renderToStaticMarkup(
    <ProviderPrivacyFilterSection provider={{ providerId: "cloud", config: { api: { baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: false } } } } as never} onSave={async () => {}} />,
  );
  assert.doesNotMatch(off, /model-provider-privacy-neural/u, "offered only inside an enabled privacy filter");
});

test("a turn whose lane did not run shows a warning shield even with nothing redacted", () => {
  const privacy = { placeholders: [], neural: { status: "unavailable" as const, reason: "The Orvlet Engine is not available to this task." } };
  assert.equal(describeTurnPrivacy(privacy), null);
  const html = renderToStaticMarkup(<TurnPrivacyShield privacy={privacy} target={null} />);
  assert.match(html, /data-testid="privacy-filter-shield"/u);
  assert.match(html, /aria-label="Privacy filter; local name detection did not run"/u);
  assert.equal(renderToStaticMarkup(<TurnPrivacyShield privacy={{ placeholders: [], neural: { status: "ran" } }} target={null} />), "", "a lane that ran and redacted nothing shows nothing");
  const counted = renderToStaticMarkup(<TurnPrivacyShield privacy={{ placeholders: ["[PERSON_1]", "[EMAIL_1]"], neural: { status: "ran" } }} target={null} />);
  assert.match(counted, /aria-label="2 values redacted before sending"/u);
});
