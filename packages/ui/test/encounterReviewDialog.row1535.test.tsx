// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: cd packages/ui && pnpm exec tsx --test test/encounterReviewDialog.row1535.test.tsx
// The Encounter review dialog (specs/encounter-review.md, row 1535) driving the real Local Host
// service against the in-process synthetic FHIR stub: connector, explicit encounter and note
// selection with the other patient's note excluded, guideline checkpoint, cited advisory findings,
// an acknowledgment bound to the revision, and the stale quarantine after the note changes.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { EncounterReviewDialog } from "../src/encounter-review/EncounterReviewDialog.js";
import { createEncounterReviewService } from "../../services/src/encounter-review/encounterReviewService.js";
import { startFhirStub } from "../../services/test/fixtures/encounter-review/fhirStubServer.js";
import { NOTE_A1_V2, syntheticResources } from "../../services/test/fixtures/encounter-review/syntheticRecords.js";

const document = testDom.window.document;
const query = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector) as T | null;
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const settle = (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function type(testId: string, value: string) {
  const input = query<HTMLInputElement>(`[data-testid="${testId}"]`)!;
  assert.ok(input, testId);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function click(element: HTMLElement | null, name: string) {
  assert.ok(element, name);
  await act(async () => element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
  await settle();
}
async function until(check: () => boolean, name: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await settle(50);
  }
  assert.fail(`timed out waiting for ${name}`);
}

test("a clinician selects an encounter and note, runs a checkpoint review, acknowledges a cited finding, and sees it quarantined after the note changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-encounter-ui-"));
  const project = join(root, "project");
  await mkdir(join(project, "guidelines"), { recursive: true });
  await copyFile(new URL("../../services/test/fixtures/encounter-review/synthetic-htn-guideline.json", import.meta.url), join(project, "guidelines", "htn.json"));
  const stub = await startFhirStub(syntheticResources());
  const service = createEncounterReviewService({ dataRoot: () => join(root, "data"), fetch: globalThis.fetch, requestTimeoutMs: 3_000 });
  const services = { encounterReviewService: service } as unknown as IServiceAccessor;
  const reactRoot = createRoot(document.getElementById("root")!);
  try {
    await act(async () =>
      reactRoot.render(
        <ServiceProvider services={services}>
          <EncounterReviewDialog target={{ workspacePath: project }} onClose={() => undefined} />
        </ServiceProvider>,
      ),
    );
    await settle();
    assert.match(query('[data-testid="encounter-advisory-notice"]')!.textContent!, /does not diagnose, prescribe, order treatment or change the record/u);

    await type("encounter-connector-title", "Synthetic FHIR");
    await type("encounter-connector-url", stub.baseUrl);
    await click(query('[data-testid="encounter-connector-add"]'), "add connector");
    await until(() => all('[data-testid="encounter-connector"]').length === 1, "connector listed");

    await type("encounter-pick-patient", "syn-a");
    await type("encounter-pick-encounter", "enc-a1");
    await click(query('[data-testid="encounter-load"]'), "load encounter");
    await until(() => Boolean(query('[data-testid="encounter-selection"]')), "selection");
    assert.match(query('[data-testid="encounter-selection"]')!.textContent!, /Avery Synthetic/u);
    assert.match(query('[data-testid="encounter-excluded"]')!.textContent!, /DocumentReference\/note-x \(names another patient\)/u);
    assert.equal(query<HTMLButtonElement>('[data-testid="encounter-start"]')!.disabled, true, "nothing is reviewed until a note is selected");
    const checkboxes = all('[data-testid="encounter-note-checkbox"]');
    assert.equal(checkboxes.length, 1, "only patient A's note can be selected");
    await click(checkboxes[0]!, "select note");

    await type("encounter-guideline-path", "guidelines/htn.json");
    await click(query('[data-testid="encounter-guideline-read"]'), "read guideline");
    await until(() => Boolean(query('[data-testid="encounter-checkpoint"]')), "checkpoints");
    await click(query('[data-testid="encounter-start"]'), "start review");
    await until(() => query('[data-testid="encounter-review-view"]')?.dataset.status === "complete", "complete review");

    const outcome = query('[data-testid="encounter-outcome"]')!;
    assert.equal(outcome.dataset.outcome, "concerns");
    assert.doesNotMatch(outcome.textContent!, /\bsafe\b/iu);
    assert.match(query('[data-testid="encounter-revision"]')!.textContent!, /DocumentReference\/note-a1\/_history\/1/u);
    const concern = all('[data-testid="encounter-finding"]').find((card) => card.dataset.outcome === "concern")!;
    assert.match(concern.textContent!, /162 mm\[Hg\]/u);
    assert.match(concern.textContent!, /synthetic-htn-visit 2026\.1, section 2\.1/u);
    assert.match(concern.textContent!, /Observation\/bp-a1\/_history\/1/u);
    await click(concern.querySelector<HTMLElement>('[data-testid="encounter-acknowledge"]'), "acknowledge");
    await until(() => /Acknowledged/u.test(all('[data-testid="encounter-finding"]').find((card) => card.dataset.outcome === "concern")!.textContent!), "acknowledged badge");

    const note = syntheticResources().find((resource) => resource.id === "note-a1")!;
    stub.put({ ...note, content: [{ attachment: { contentType: "text/plain", data: Buffer.from(NOTE_A1_V2).toString("base64") } }] });
    await click(query('[data-testid="encounter-check-revision"]'), "check revision");
    await until(() => Boolean(query('[data-testid="encounter-quarantine"]')), "quarantine banner");
    assert.match(query('[data-testid="encounter-quarantine"]')!.textContent!, /record changed after this review.*note-a1 changed from version 1 to 2/u);
    assert.equal(all('[data-testid="encounter-acknowledge"]').length, 0, "quarantined findings cannot be decided");
    assert.ok(stub.methods.every((method) => method === "GET"));
  } finally {
    await act(async () => reactRoot.unmount());
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});
