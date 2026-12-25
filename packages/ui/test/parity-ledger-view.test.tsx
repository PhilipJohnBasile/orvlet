// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { IParityLedgerService, IServiceAccessor } from "@orvlet/services";
import type {
  AppendParityVersionRequest,
  CreateParityLedgerRequest,
  ExportParityLedgerRequest,
  ExportParityLedgerResult,
  ImportParityLedgerRequest,
  ParityLedgerChangeEvent,
  ParityLedgerSnapshot,
  RecordParitySourceAuditRequest,
  VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { ParityLedgerView } from "../src/parity-ledger/ParityLedgerView.js";

after(() => testDom.window.close());

function createMockLedgerService(initial: ParityLedgerSnapshot | null) {
  let snapshot = initial;
  const emitter = new Emitter<ParityLedgerChangeEvent>();
  const calls: string[] = [];

  const service: IParityLedgerService = {
    onDidChangeLedger: emitter.event,
    async discoverLedger({ workspace }) {
      return {
        found: Boolean(snapshot),
        workspaceKey: workspace.workspacePath,
        ledgerDir: snapshot?.ledgerDir ?? null,
        sourceKind: snapshot?.sourceKind ?? null,
        dataVersion: snapshot?.versions[snapshot.versions.length - 1]?.id ?? null,
        projectName: snapshot?.meta.projectName ?? null,
        rowCount: snapshot?.baseRows.length ?? 0,
      };
    },
    async loadLedger() {
      calls.push("loadLedger");
      return snapshot;
    },
    async createLedger(req: CreateParityLedgerRequest) {
      calls.push(`createLedger:${req.templateId}:${req.projectName}`);
      snapshot = {
        workspaceKey: req.workspace.workspacePath,
        ledgerDir: req.ledgerDir ?? ".orvlet/parity-ledger",
        sourceKind: "orvlet-project",
        meta: {
          schemaVersion: 1,
          projectName: req.projectName,
          subtitle: req.subtitle ?? "Capability audit",
          description: req.description ?? "Project parity ledger",
          ownerLabel: req.ownerLabel ?? "Project owner",
          createdUTC: "2026-12-01T00:00:00Z",
          updatedUTC: "2026-12-01T00:00:00Z",
          groups: { core: "Core workflows", sec: "Security" },
        },
        baseRows: [
          {
            app: "Core App",
            g: "core",
            feature: "Fast local search",
            what: "Instant search across all rows.",
            status: "Have",
            size: "S",
            evidence: "Verified in unit suite.",
          },
          {
            app: "Core App",
            g: "sec",
            feature: "Hardened export containment",
            what: "Rejects path traversal and symlinks outside workspace.",
            status: "Partial",
            size: "M",
            evidence: "Shared wave audit evidence.",
            notes: "Remaining: add symlink fuzz tests and packaged check.",
          },
        ],
        versions: [
          {
            id: "v1",
            date: "2026-12-01",
            title: "Initial baseline",
            notes: ["Created baseline ledger."],
            changes: [],
          },
        ],
        comparators: [{ name: "Core App", group: "core" }],
        mappings: [],
        sourceAudits: [],
        gitHead: "abc123456789",
      };
      return snapshot;
    },
    async importLedger(_req: ImportParityLedgerRequest) {
      throw new Error("not used in test");
    },
    async appendVersion(req: AppendParityVersionRequest) {
      calls.push(`appendVersion:${req.title}`);
      assert.ok(snapshot);
      const nextId = `v${snapshot.versions.length + 1}`;
      snapshot = {
        ...snapshot,
        versions: [
          ...snapshot.versions,
          {
            id: nextId,
            date: "2026-12-01",
            title: req.title,
            notes: [`Recorded ${nextId}.`],
            ...(req.added ? { added: req.added } : {}),
            changes: req.changes ?? [],
          },
        ],
      };
      return snapshot;
    },
    async upsertComparator() {
      assert.ok(snapshot);
      return snapshot;
    },
    async recordSourceAudit(_req: RecordParitySourceAuditRequest) {
      assert.ok(snapshot);
      return snapshot;
    },
    async verifySourceAudit(): Promise<VerifyParitySourceAuditResult> {
      calls.push("verifySourceAudit");
      return {
        ledgerVersion: "v1",
        snapshotHead: "abc123456789",
        currentGitHead: "abc123456789",
        headMatches: true,
        checkedUTC: "2026-12-01T12:00:00Z",
        totalFiles: 2,
        verifiedCount: 2,
        driftedCount: 0,
        missingCount: 0,
        outsideCount: 0,
        files: [
          { path: "src/export.ts", expectedSha256: "aaaa", actualSha256: "aaaa", status: "verified" },
          { path: "src/guard.ts", expectedSha256: "bbbb", actualSha256: "bbbb", status: "verified" },
        ],
      };
    },
    async exportBundle(req: ExportParityLedgerRequest): Promise<ExportParityLedgerResult> {
      calls.push(`exportBundle:${req.projectName ?? ""}`);
      return {
        exportDir: ".orvlet/parity-ledger-export/client-demo",
        htmlPath: ".orvlet/parity-ledger-export/client-demo/index.html",
        dataDir: ".orvlet/parity-ledger-export/client-demo/parity-data",
        manifestPath: ".orvlet/parity-ledger-export/client-demo/parity-data/manifest.json",
        rowCount: 2,
        versionId: "v1",
        exportedUTC: "2026-12-01T12:00:00Z",
      };
    },
  };
  return { service, calls, dispose: () => emitter.dispose() };
}

async function mountView(
  service: IParityLedgerService,
  props: { workspacePath: string; workspaceIdentity?: string; onCreateTask?: (o: { initialPrompt?: string }) => void },
  run: (container: HTMLDivElement) => Promise<void>,
) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  const accessor = { parityLedgerService: service } as unknown as IServiceAccessor;
  try {
    await act(async () => {
      root.render(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(
            ServiceProvider,
            { services: accessor },
            React.createElement(ParityLedgerView, props),
          ),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    await run(container);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
}

test("empty onboarding studio creates a project parity ledger and transitions to live workbench", async () => {
  const mock = createMockLedgerService(null);
  const createdTasks: string[] = [];
  await mountView(
    mock.service,
    {
      workspacePath: "/tmp/client-demo",
      onCreateTask: ({ initialPrompt }) => {
        if (initialPrompt) createdTasks.push(initialPrompt);
      },
    },
    async (container) => {
      assert.ok(container.querySelector('[data-testid="parity-ledger-empty-studio"]'));
      const submitBtn = container.querySelector<HTMLButtonElement>('[data-testid="parity-create-submit"]');
      assert.ok(submitBtn);
      await act(async () => {
        submitBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.ok(container.querySelector('[data-testid="parity-ledger-workbench"]'));
      assert.ok(mock.calls.some((c) => c.startsWith("createLedger:competitive-parity:")));

      // Verify Open Queue 1-click Run-as-Task handoff preserves full remaining gate.
      const runBtn = container.querySelector<HTMLButtonElement>('[data-testid="parity-run-task-1"]');
      assert.ok(runBtn);
      await act(async () => {
        runBtn.click();
      });
      assert.equal(createdTasks.length, 1);
      assert.match(createdTasks[0]!, /Hardened export containment/);
      assert.match(createdTasks[0]!, /add symlink fuzz tests and packaged check/);
    },
  );
  mock.dispose();
});

test("workbench verifies disk SHA-256 hashes, shows shared-batch callout in inspector, and appends updates", async () => {
  const seeded: ParityLedgerSnapshot = {
    workspaceKey: "/tmp/acme",
    ledgerDir: ".orvlet/parity-ledger",
    sourceKind: "orvlet-project",
    meta: {
      schemaVersion: 1,
      projectName: "Acme Workbench",
      subtitle: "Live source-verified parity ledger",
      description: "Audit ledger",
      ownerLabel: "Acme owner",
      createdUTC: "2026-12-01T00:00:00Z",
      updatedUTC: "2026-12-01T00:00:00Z",
      groups: { core: "Core", sec: "Security" },
      appAliases: { "mlx-serve": "mlx-serve (ddalcu)" },
      appDisplayNames: { AO: "Agent Orchestrator" },
    },
    baseRows: [
      {
        app: "AO",
        g: "sec",
        feature: "Import guard A",
        what: "Strips unsafe tool grants on import.",
        status: "Partial",
        size: "S",
        evidence: "Shared batch summary.",
        notes: "Remaining: verify desktop import dialog.",
      },
      {
        app: "mlx-serve",
        g: "sec",
        feature: "Import guard B",
        what: "Blocks ambient dotenv leakage.",
        status: "Have",
        size: "S",
        evidence: "Shared batch summary.",
        notes: "",
      },
    ],
    versions: [
      { id: "v1", date: "2026-12-01", title: "Baseline", notes: ["Initial baseline."], changes: [] },
    ],
    comparators: [{ name: "AO", group: "sec" }, { name: "mlx-serve (ddalcu)", group: "sec" }],
    mappings: [
      {
        app: "mlx-serve",
        feature: "Shared import protection",
        rowIndices: [0, 1],
        assessment: "Derived from linked rows 0 (Partial) and 1 (Have).",
      },
    ],
    sourceAudits: [
      {
        ledgerVersion: "v1",
        reviewedUTC: "2026-12-01T10:00:00Z",
        sourceHead: "abc123456789",
        summary: "Security wave 1",
        records: [
          {
            row: 0,
            state: "Partly integrated",
            basis: "Shared batch summary.",
            checks: ["tests/import.test.ts"],
            sourceHashes: { "src/export.ts": "aaaa" },
          },
          {
            row: 1,
            state: "Partly integrated",
            basis: "Shared batch summary.",
            checks: ["tests/import.test.ts"],
            sourceHashes: { "src/guard.ts": "bbbb" },
          },
        ],
      },
    ],
    gitHead: "abc123456789",
  };

  const mock = createMockLedgerService(seeded);
  await mountView(mock.service, { workspacePath: "/tmp/acme" }, async (container) => {
    // 0. App display names and canonical alias merges render cleanly across comparator bars & matrix.
    const barsText = container.querySelector('[data-testid="parity-comparator-bars"]')?.textContent ?? "";
    assert.match(barsText, /Agent Orchestrator/);
    assert.match(barsText, /mlx-serve \(ddalcu\)/);

    const mapChip = container.querySelector<HTMLButtonElement>('[data-testid="parity-chip-mappings"]');
    assert.ok(mapChip);
    await act(async () => {
      mapChip.click();
    });
    assert.match(container.textContent ?? "", /Shared import protection/);

    // 1. Live SHA-256 disk check banner renders cleanly.
    const verifyBtn = container.querySelector<HTMLButtonElement>('[data-testid="parity-verify-disk-hashes"]');
    assert.ok(verifyBtn);
    await act(async () => {
      verifyBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const banner = container.querySelector('[data-testid="parity-verification-banner"]');
    assert.ok(banner);
    assert.match(banner.textContent ?? "", /2 verified/);

    // 2. Open Row #0 inspector dialog -> confirm shared-batch callout, Copy prompt button, and append-only update!
    const inspectBtn = container.querySelector<HTMLButtonElement>('[data-testid="parity-inspect-0"]');
    assert.ok(inspectBtn);
    await act(async () => {
      inspectBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    const callout = testDom.window.document.querySelector('[data-testid="parity-shared-batch-callout"]');
    assert.ok(callout, "Shared batch audit context callout should be visible for shared-basis rows");
    assert.ok(
      testDom.window.document.querySelector('[data-testid="parity-dialog-copy-prompt"]'),
      "Copy prompt button should be rendered in row inspector",
    );

    const editToggle = testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="parity-dialog-edit-toggle"]');
    assert.ok(editToggle);
    await act(async () => {
      editToggle.click();
    });
    const saveBtn = testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="parity-edit-save"]');
    assert.ok(saveBtn);
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(mock.calls.some((c) => c.startsWith("appendVersion:")));
  });
  mock.dispose();
});

test("refuses remote workspaces cleanly without touching local files", async () => {
  const mock = createMockLedgerService(null);
  await mountView(
    mock.service,
    { workspacePath: "/srv/remote-repo", workspaceIdentity: "remote:ssh:host:/srv/remote-repo" },
    async (container) => {
      assert.ok(container.querySelector('[data-testid="parity-ledger-remote-unsupported"]'));
      assert.equal(mock.calls.length, 0);
    },
  );
  mock.dispose();
});
