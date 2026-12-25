// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/trainVerifierLab.row2796.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { StoredAudit, TrainingRequest, TrainingResult } from "@orvlet/shared";
import { TrainVerifierLab } from "../src/settings/model-library/TrainVerifierLab.js";
import { describeAudit, describeBand, labRequest, parseCommand, parseFraction, percent } from "../src/settings/model-library/trainVerifierLabModel.js";

const report = (usable: boolean) => ({ name: "v", good: 30, bad: 30, falsePositives: usable ? 0 : 30, falseNegatives: 1, errors: 0, falsePositiveRate: usable ? 0 : 1, falseNegativeRate: 1 / 30, falsePositiveUpper95: usable ? 0.114 : 1, maxFalsePositiveRate: 0.1, usable, reasons: usable ? [] : ["false-positive rate 1.000 exceeds the limit 0.1"] });
const stored = (usable: boolean): StoredAudit => ({ id: "0123456789ab", command: ["/bin/v"], goldPath: "/g.jsonl", createdAt: "2026-11-01T00:00:00.000Z", fingerprint: "a".repeat(64), report: report(usable) });

test("parsing, request building and wording", () => {
  assert.deepEqual(parseCommand('/usr/bin/python3 "/a b/v.py"', "verifier"), ["/usr/bin/python3", "/a b/v.py"]);
  assert.throws(() => parseCommand("  ", "verifier"), /Enter the verifier command/u);
  assert.throws(() => parseCommand("rel/v.py", "verifier"), /absolute path/u);
  assert.equal(parseFraction("0.1", "Limit"), 0.1);
  assert.throws(() => parseFraction("2", "Limit"), /between 0 and 1/u);
  assert.equal(percent(null), "n/a");
  assert.equal(labRequest({ action: "list" }).op, "verifierLab");
  assert.throws(() => labRequest({ action: "audit", command: [], goldPath: "/g", maxFalsePositiveRate: 0.1 }));
  assert.match(describeAudit(report(true)).join("\n"), /0 of 30 = 0\.0%.*95% upper bound 11\.4%[\s\S]*usable/u);
  assert.match(describeAudit(report(false)).at(-1) ?? "", /^Verdict: refused\. false-positive rate 1\.000/u);
  const band = { k: 4, easyMin: 0.8, hardMax: 0.3, total: 10, unscored: 0, bands: { easy: { size: 5, meanPassRate: 1 }, medium: { size: 2, meanPassRate: 0.5 }, hard: { size: 3, meanPassRate: 0 } }, hardWithZeroPasses: 3, verifierAudit: null, heldOut: [] };
  assert.match(describeBand(band, "/d.hard-band.jsonl", 3).join("\n"), /Easy 5.*medium 2.*hard 3[\s\S]*Wrote 3 hard rows to \/d\.hard-band\.jsonl\. The original file was not changed/u);
  assert.match(describeBand(band, "", 0).at(-1) ?? "", /No hard rows/u);
});

const setValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

test("the card sends an audit and shows the refusal wording and the stored audits", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const seen: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    seen.push(request);
    if (request.op === "verifierLab" && request.request.action === "audit") return { ok: true, verifierLab: { networkDenied: true, audit: stored(false) } };
    return { ok: true, verifierLab: { networkDenied: true, audits: [] } };
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TrainVerifierLab models={[]} call={call} />));
    const run = container.querySelector<HTMLButtonElement>('[data-testid="verifier-lab-audit-run"]')!;
    assert.equal(run.disabled, true);
    await act(async () => setValue(container.querySelector<HTMLInputElement>('[aria-label="Verifier command"]')!, "/usr/bin/python3 /v.py"));
    await act(async () => setValue(container.querySelector<HTMLInputElement>('[aria-label="Gold set"]')!, "/g.jsonl"));
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(seen.find((item) => item.op === "verifierLab" && item.request.action === "audit"), { op: "verifierLab", request: { action: "audit", command: ["/usr/bin/python3", "/v.py"], goldPath: "/g.jsonl", maxFalsePositiveRate: 0.1 } });
    assert.match(container.querySelector('[data-testid="verifier-lab-result-audit"]')?.textContent ?? "", /Verdict: refused\. false-positive rate 1\.000/u);
    await act(async () => setValue(container.querySelector<HTMLInputElement>('[aria-label="False-positive limit"]')!, "7"));
    await act(async () => run.click());
    assert.match(container.querySelector('[data-testid="verifier-lab-error"]')?.textContent ?? "", /between 0 and 1/u);
  } finally {
    await act(async () => root.unmount());
  }
});
