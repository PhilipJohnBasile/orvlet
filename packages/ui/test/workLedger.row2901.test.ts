// Row 2901: the Agent Manager's work ledger panel — the easiest-first groups, the next row, a
// stale claim and a hold, and the user's add and claim reaching the service. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workLedger.row2901.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { WorkLedgerSnapshot } from "@orvlet/shared/work-ledger";
import {
  workLedgerGroups,
  workLedgerNextText,
  workLedgerRowMeta,
  workLedgerStaleText,
  workLedgerSummaryText,
} from "../src/agent-manager/workLedgerModel.js";

const NOW = 1_700_000_000_000;

const report = (rows: WorkLedgerSnapshot["rows"], overrides: Partial<WorkLedgerSnapshot> = {}): WorkLedgerSnapshot => ({
  rows,
  summary: {
    Missing: rows.filter((row) => row.status === "Missing").length,
    Partial: rows.filter((row) => row.status === "Partial").length,
    Have: rows.filter((row) => row.status === "Have").length,
  },
  next: rows.find((row) => row.status === "Missing" && !row.claim && !row.hold)
    ? (() => {
        const next = rows.find((row) => row.status === "Missing" && !row.claim && !row.hold)!;
        return { i: next.i, requirement: next.requirement, size: next.size, status: next.status };
      })()
    : undefined,
  staleClaims: [],
  holds: [],
  ...overrides,
});

const row = (overrides: Partial<WorkLedgerSnapshot["rows"][number]> = {}): WorkLedgerSnapshot["rows"][number] => ({
  i: 1,
  requirement: "Wire the queue panel",
  size: "M",
  status: "Missing",
  notes: "",
  revision: 1,
  addedBy: "lead",
  addedAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

test("groups put Missing before Partial before Have, easiest first inside each", () => {
  const view = report([
    row({ i: 9, requirement: "Large", size: "L", status: "Have" }),
    row({ i: 3, requirement: "Small partial", size: "S", status: "Partial" }),
    row({ i: 2, requirement: "Small missing", size: "S" }),
    row({ i: 1, requirement: "Medium missing", size: "M" }),
  ]);
  const groups = workLedgerGroups(view);
  assert.deepEqual(groups.map((group) => group.status), ["Missing", "Partial", "Have"]);
  assert.deepEqual(groups[0]!.rows.map((entry) => entry.i), [2, 1]);
  assert.equal(workLedgerSummaryText(view), "2 Missing · 1 Partial · 1 Have");
  assert.match(workLedgerNextText(view), /Next easiest: #2 \(S\) Small missing/u);
});

test("a filed Have names its real run, a hold and a stale claim each get one line", () => {
  const have = row({
    i: 2,
    requirement: "Filed",
    status: "Have",
    verdict: { verdict: "HAVE", evidence: "It ran", realRun: { kind: "app", receipt: "docs/receipt.json" }, by: "alpha", at: NOW },
  });
  assert.match(workLedgerRowMeta(have), /real run app at docs\/receipt\.json/u);
  const stale = report([row({ i: 4, claim: { by: "alpha", token: "tok", at: NOW - 3 * 60 * 60_000 } })], {
    staleClaims: [{ i: 4, by: "alpha", at: NOW - 3 * 60 * 60_000, ageMs: 3 * 60 * 60_000 }],
  });
  assert.match(workLedgerStaleText(stale, NOW) ?? "", /Stale claim: #4 held by alpha for 3 h 0 min/u);
});

test("the panel shows the groups, the stale claim and a hold; Add and Claim reach the service", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
  const names = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "customElements", "DocumentFragment", "Node", "Element", "HTMLButtonElement", "MutationObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"];
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { WorkLedgerPanel } = await import("../src/agent-manager/AgentManagerWorkLedger.js");
  const changes: unknown[] = [];
  let shown = report([
    row({ i: 2, requirement: "Wire the queue panel", size: "S" }),
    row({ i: 5, requirement: "Slow row", claim: { by: "alpha", token: "tok", at: Date.now() - 3 * 60 * 60_000 } }),
    row({ i: 7, requirement: "Parked row", hold: { reason: "Owner decision", by: "user", at: Date.now() } }),
  ], {
    staleClaims: [{ i: 5, by: "alpha", at: Date.now() - 3 * 60 * 60_000, ageMs: 3 * 60 * 60_000 }],
    holds: [{ i: 7, reason: "Owner decision", by: "user", at: Date.now() }],
  });
  const service = {
    getWorkLedger: async () => shown,
    changeWorkLedger: async ({ change }: { change: unknown }) => {
      changes.push(change);
      if ((change as { kind: string }).kind === "add") {
        shown = report([...shown.rows, row({ i: 8, requirement: "Added by the user", size: "S" })]);
      }
      return { ok: true as const, ledger: shown };
    },
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  const doc = dom.window.document;
  const settle = async (predicate: () => boolean, what: string) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (predicate()) return;
      await act(async () => new Promise((done) => setTimeout(done, 20)));
    }
    assert.fail(`Timed out waiting for ${what}: ${doc.body.textContent}`);
  };
  const setValue = async (element: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(createElement(WorkLedgerPanel, { service, projects: [{ workspacePath: "/p/a", label: "A" }] })));
    await settle(() => doc.querySelectorAll('[data-testid="work-ledger-row"]').length === 3, "three rows");
    const summary = doc.querySelector('[data-testid="work-ledger-summary"]')?.textContent ?? "";
    assert.match(summary, /3 Missing · 0 Partial · 0 Have/u);
    assert.match(doc.querySelector('[data-testid="work-ledger-stale"]')?.textContent ?? "", /Stale claim: #5/u);
    assert.match(doc.querySelector('[data-testid="work-ledger-hold"]')?.textContent ?? "", /On hold: #7/u);
    assert.match(doc.querySelector('[data-testid="work-ledger-next"]')?.textContent ?? "", /#2 \(S\)/u);

    const number = doc.querySelector('input[aria-label="Number of the new work ledger row"]') as HTMLInputElement;
    const requirement = doc.querySelector('input[aria-label="Requirement of the new work ledger row"]') as HTMLInputElement;
    await setValue(doc.querySelector<HTMLInputElement>('input[aria-label="Notes"]')!, "User note");
    await setValue(number, "8");
    await setValue(requirement, "Added by the user");
    const add = Array.from(doc.querySelectorAll("button")).find((button) => button.textContent === "Add row")!;
    await act(async () => add.click());
    await settle(() => changes.length === 1, "the add call");
    assert.deepEqual(changes[0], { notes: "User note", kind: "add", i: 8, requirement: "Added by the user", size: "S" });

    const claim = doc.querySelector('button[aria-label="Claim row 2"]') as HTMLButtonElement;
    await act(async () => claim.click());
    await settle(() => changes.length === 2, "the claim call");
    assert.deepEqual(changes[1], { kind: "claim", i: 2, revision: 1 });
    const reason = doc.querySelector<HTMLInputElement>('input[aria-label="Reason to hold row 2"]')!;
    await setValue(reason, "Pending review");
    await act(async () => reason.form!.requestSubmit());
    assert.deepEqual(changes[2], { kind: "hold", i: 2, revision: 1, reason: "Pending review" });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
