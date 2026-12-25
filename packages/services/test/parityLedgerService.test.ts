// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildComparatorCoverage,
  computeParityCounts,
  deriveComparatorMappingStatus,
  replayParityRowsAt,
} from "@orvlet/shared/parity-ledger";
import { createParityLedgerFsStore } from "../src/parity-ledger/adapters/ledgerFsStore.js";
import { createParityLedgerService } from "../src/parity-ledger/app/parityLedgerService.js";
import { EXPORT_HTML_SCRIPT } from "../src/parity-ledger/adapters/exportHtmlScript.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

async function withTempWorkspace(run: (workspacePath: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-parity-ledger-test-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("creates ledgers from templates, appends immutable versions, and preserves v1 replay", async () => {
  await withTempWorkspace(async (workspacePath) => {
    const service = createParityLedgerService({ store: createParityLedgerFsStore({ cacheDir: null }) });
    const events: string[] = [];
    const sub = service.onDidChangeLedger((e) => events.push(`${e.ledgerDir}:${e.versionId}`));

    const before = await service.discoverLedger({ workspace: { workspacePath } });
    assert.equal(before.found, false);

    const created = await service.createLedger({
      workspace: { workspacePath },
      projectName: "Client Acme Portal",
      subtitle: "Delivery acceptance ledger",
      templateId: "client-delivery",
    });
    assert.equal(created.meta.projectName, "Client Acme Portal");
    assert.equal(created.versions.length, 1);
    assert.equal(created.baseRows.length, 3);

    const discovered = await service.discoverLedger({ workspace: { workspacePath } });
    assert.equal(discovered.found, true);
    assert.equal(discovered.dataVersion, "v1");
    assert.equal(discovered.rowCount, 3);

    const v2 = await service.appendVersion({
      workspace: { workspacePath },
      title: "Add SSO audit row and promote export row",
      added: [
        {
          app: "Core Web App",
          g: "qa",
          feature: "SAML SSO strict audience check",
          what: "Rejects mismatched SAML audiences with structured audit log.",
          status: "Missing",
          size: "S",
          evidence: "Queued for sprint 2.",
          notes: "Remaining: wire audience verifier and integration test.",
        },
      ],
      changes: [
        {
          i: 1,
          status: "Have",
          evidence: "Streaming JSON export & integrity checksum verified on 100k rows.",
          notes: "",
        },
      ],
    });

    assert.equal(v2.versions.length, 2);
    assert.equal(v2.versions[1]?.id, "v2");

    // v1 replay must remain untouched (immutability).
    const rowsV1 = replayParityRowsAt(v2.baseRows, v2.versions, 0);
    assert.equal(rowsV1.length, 3);
    assert.equal(rowsV1[1]?.status, "Partial");

    // v2 replay reflects added row and status promotion.
    const rowsV2 = replayParityRowsAt(v2.baseRows, v2.versions, 1);
    assert.equal(rowsV2.length, 4);
    assert.equal(rowsV2[1]?.status, "Have");
    assert.equal(rowsV2[3]?.feature, "SAML SSO strict audience check");
    assert.deepEqual(events, [".orvlet/parity-ledger:v1", ".orvlet/parity-ledger:v2"]);
    sub.dispose();
    service.disposeAll();
  });
});

test("pins real workspace file SHA-256 hashes and detects verified, drifted, and missing files", async () => {
  await withTempWorkspace(async (workspacePath) => {
    const service = createParityLedgerService({ store: createParityLedgerFsStore({ cacheDir: null }) });
    await writeFile(join(workspacePath, "feature.ts"), "export const version = 1;\n", "utf8");
    await writeFile(join(workspacePath, "guard.ts"), "export const safe = true;\n", "utf8");

    await service.createLedger({
      workspace: { workspacePath },
      projectName: "Audit Demo",
      templateId: "competitive-parity",
    });

    const audited = await service.recordSourceAudit({
      workspace: { workspacePath },
      summary: "Wave 1 byte-pinned source audit",
      rowIds: [0, 1],
      state: "Partly integrated",
      basis: "Verified feature.ts and guard.ts on local workspace.",
      checks: ["tests/feature.test.ts"],
      sourceFiles: ["feature.ts", "guard.ts"],
    });
    assert.equal(audited.sourceAudits.length, 1);
    assert.equal(Object.keys(audited.sourceAudits[0]?.records[0]?.sourceHashes ?? {}).length, 2);

    const checkClean = await service.verifySourceAudit({ workspace: { workspacePath } });
    assert.equal(checkClean.totalFiles, 2);
    assert.equal(checkClean.verifiedCount, 2);
    assert.equal(checkClean.driftedCount, 0);
    assert.equal(checkClean.missingCount, 0);

    // Mutate one file and delete the other.
    await writeFile(join(workspacePath, "feature.ts"), "export const version = 2;\n", "utf8");
    await unlink(join(workspacePath, "guard.ts"));

    const checkAfter = await service.verifySourceAudit({ workspace: { workspacePath } });
    assert.equal(checkAfter.verifiedCount, 0);
    assert.equal(checkAfter.driftedCount, 1);
    assert.equal(checkAfter.missingCount, 1);
    service.disposeAll();
  });
});

test("rejects remote workspace identities, path traversal, and symlink escapes", async () => {
  await withTempWorkspace(async (workspacePath) => {
    const outsideDir = await mkdtemp(join(tmpdir(), "orvlet-outside-"));
    try {
      const outsideSecret = join(outsideDir, "secret.txt");
      await writeFile(outsideSecret, "do-not-read", "utf8");
      await symlink(outsideSecret, join(workspacePath, "escape-link.txt"));

      const service = createParityLedgerService({ store: createParityLedgerFsStore({ cacheDir: null }) });
      const remoteDisc = await service.discoverLedger({
        workspace: { workspacePath, workspaceIdentity: "remote:ssh:prod-box:/srv/app" },
      });
      assert.equal(remoteDisc.found, false);
      assert.equal(remoteDisc.isRemoteUnsupported, true);

      await assert.rejects(
        () =>
          service.createLedger({
            workspace: { workspacePath, workspaceIdentity: "remote:ssh:prod-box:/srv/app" },
            projectName: "Remote",
            templateId: "blank",
          }),
        /local workspace/i,
      );

      await assert.rejects(
        () =>
          service.createLedger({
            workspace: { workspacePath },
            projectName: "Escape",
            templateId: "blank",
            ledgerDir: "../escape-dir",
          }),
        /relative to the workspace root/i,
      );

      await service.createLedger({
        workspace: { workspacePath },
        projectName: "Containment Test",
        templateId: "competitive-parity",
      });

      await assert.rejects(
        () =>
          service.recordSourceAudit({
            workspace: { workspacePath },
            summary: "Bad symlink",
            rowIds: [0],
            state: "Partly integrated",
            basis: "Attempt symlink escape",
            sourceFiles: ["escape-link.txt"],
          }),
        /escapes workspace root|does not exist inside workspace/i,
      );
      service.disposeAll();
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });
});

test("exports standalone offline HTML + JSON bundle and round-trips into a second workspace", async () => {
  await withTempWorkspace(async (srcWorkspace) => {
    await withTempWorkspace(async (destWorkspace) => {
      const service = createParityLedgerService({ store: createParityLedgerFsStore({ cacheDir: null }) });
      const created = await service.createLedger({
        workspace: { workspacePath: srcWorkspace },
        projectName: "Partner Widget Pro",
        subtitle: "Q4 partner comparison",
        templateId: "release-readiness",
      });

      const exported = await service.exportBundle({
        workspace: { workspacePath: srcWorkspace },
        projectName: "Partner Widget Pro (Shared)",
      });
      assert.equal(exported.rowCount, 4);
      assert.equal(exported.versionId, "v1");

      const htmlText = await readFile(join(srcWorkspace, exported.htmlPath), "utf8");
      assert.ok(htmlText.includes("Partner Widget Pro (Shared)"));
      assert.ok(htmlText.includes('id="ledger-payload-json"'));
      assert.ok(htmlText.includes('id="open-mode-buildable"'));
      assert.ok(htmlText.includes('id="dlg-copy-task"'));
      assert.ok(htmlText.includes('id="export-json"'));
      // Verify inline standalone JS compiles cleanly with zero syntax errors.
      assert.doesNotThrow(() => new Function(EXPORT_HTML_SCRIPT));

      const portableJson = JSON.stringify({
        meta: created.meta,
        baseRows: created.baseRows,
        versions: created.versions,
        comparators: created.comparators,
        mappings: created.mappings,
        sourceAudits: created.sourceAudits,
      });

      const imported = await service.importLedger({
        workspace: { workspacePath: destWorkspace },
        projectName: "Recreated For Partner",
        bundleJson: portableJson,
      });
      assert.equal(imported.meta.projectName, "Recreated For Partner");
      assert.equal(imported.baseRows.length, 4);
      service.disposeAll();
    });
  });
});

test("uses disposable SQLite compressed read-cache, invalidates on mutation, and gzip-compresses large HTML exports", async () => {
  await withTempWorkspace(async (workspacePath) => {
    await withTempWorkspace(async (cacheDir) => {
      const store = createParityLedgerFsStore({ cacheDir });
      const service = createParityLedgerService({ store });

      await service.createLedger({
        workspace: { workspacePath },
        projectName: "Large Compressed Ledger",
        templateId: "competitive-parity",
      });

      // Append enough rows to exceed EXPORT_GZIP_THRESHOLD_BYTES (32 KiB).
      const bulkRows = Array.from({ length: 140 }, (_, idx) => ({
        app: idx % 2 === 0 ? "AO" : "mlx-serve",
        g: "core",
        feature: `Capability benchmark item #${idx}`,
        what: `Detailed verification criterion for item #${idx} ensuring deterministic replay and strict parity compliance.`,
        status: idx % 3 === 0 ? "Have" : idx % 3 === 1 ? "Partial" : "Missing",
        size: "M",
        evidence: `Verified implementation artifact and regression checks for item #${idx}.`,
        notes: idx % 3 === 0 ? "" : `Remaining: complete end-to-end validation for item #${idx}.`,
      }));
      await service.appendVersion({
        workspace: { workspacePath },
        title: "Add 140 rows to verify SQLite cache and gzipped standalone HTML export",
        added: bulkRows,
      });

      // Warm SQLite cache discovery + reload.
      const fastDisc = await service.discoverLedger({ workspace: { workspacePath } });
      assert.equal(fastDisc.found, true);
      assert.equal(fastDisc.dataVersion, "v2");
      assert.equal(fastDisc.rowCount, 144);
      const cachedLoad = await service.loadLedger({ workspace: { workspacePath } });
      assert.ok(cachedLoad);
      assert.equal(cachedLoad.versions.length, 2);

      // Export large ledger -> must embed gzip-compressed base64 payload and decompress via DecompressionStream!
      const exported = await service.exportBundle({ workspace: { workspacePath } });
      const htmlText = await readFile(join(workspacePath, exported.htmlPath), "utf8");
      const match = /<script id="ledger-payload-gzip" type="application\/gzip\+base64">([^<]+)<\/script>/.exec(htmlText);
      assert.ok(match && match[1], "Large export should use gzip+base64 embedded payload");

      const gzBytes = Buffer.from(match[1], "base64");
      const stream = new Blob([gzBytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      const decodedText = await new Response(stream).text();
      assert.ok(gzBytes.length < decodedText.length / 2, "Gzipped payload should achieve >2x compression");
      const decoded = JSON.parse(decodedText) as { versions: unknown[]; meta: { projectName: string } };
      assert.equal(decoded.meta.projectName, "Large Compressed Ledger");
      assert.equal(decoded.versions.length, 2);

      // Mutating via appendVersion must invalidate & refresh the SQLite cache immediately.
      await service.appendVersion({
        workspace: { workspacePath },
        title: "Promote row 0",
        changes: [{ i: 1, status: "Have", evidence: "Promoted.", notes: "" }],
      });
      const afterDisc = await service.discoverLedger({ workspace: { workspacePath } });
      assert.equal(afterDisc.dataVersion, "v3");
      service.disposeAll();
    });
  });
});

test(
  "auto-discovers and losslessly loads Orvlet's own docs/parity-data/ ledger with aliases & rowIndices",
  { skip: !existsSync(join(REPO_ROOT, "docs/parity-data")) },
  async () => {
  await withTempWorkspace(async (cacheDir) => {
    const service = createParityLedgerService({ store: createParityLedgerFsStore({ cacheDir }) });
    const discovered = await service.discoverLedger({
      workspace: { workspacePath: REPO_ROOT, ledgerDir: "docs/parity-data" },
    });
    assert.equal(discovered.found, true);
    assert.equal(discovered.sourceKind, "docs-parity-data");
    assert.equal(discovered.projectName, "Orvlet Parity Ledger");
    assert.ok(discovered.dataVersion && /^v\d+$/.test(discovered.dataVersion));
    assert.ok(discovered.rowCount >= 3434);

    const loaded = await service.loadLedger({
      workspace: { workspacePath: REPO_ROOT, ledgerDir: "docs/parity-data" },
    });
    assert.ok(loaded);
    assert.equal(loaded.meta.appAliases?.["mlx-serve"], "mlx-serve (ddalcu)");
    assert.equal(loaded.meta.appDisplayNames?.AO, "Agent Orchestrator");
    assert.equal(loaded.meta.groups.group4, "Model runtimes");

    const latestRows = replayParityRowsAt(loaded.baseRows, loaded.versions, loaded.versions.length - 1);
    const counts = computeParityCounts(latestRows);
    assert.equal(counts.total, discovered.rowCount);
    assert.ok(counts.Have >= 3117);
    assert.ok(latestRows[3433]?.feature.includes("Project Parity Ledger"));

    // Verify canonical alias merge, friendly display names, and multi-row rowIndices status derivation.
    const coverage = buildComparatorCoverage(latestRows, loaded.comparators, loaded.mappings, true, loaded.meta);
    const aoBar = coverage.find((b) => b.app === "AO");
    assert.equal(aoBar?.displayName, "Agent Orchestrator");
    assert.equal(coverage.find((b) => b.app === "mlx-serve"), undefined);
    assert.ok(coverage.find((b) => b.app === "mlx-serve (ddalcu)"));
    assert.equal(deriveComparatorMappingStatus(latestRows, { rowIndices: [] }), "Needs review");
    const totalShared = coverage.reduce((acc, b) => acc + b.shared, 0);
    assert.ok(totalShared >= 2000, `Expected >= 2000 shared mappings, got ${totalShared}`);

    const v1378Audits = loaded.sourceAudits.filter((s) => s.ledgerVersion === "v1378");
    assert.ok(v1378Audits.length >= 1);
    assert.equal(v1378Audits[v1378Audits.length - 1]?.records.length, 29);
    service.disposeAll();
  });
});
