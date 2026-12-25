// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local Host single-owner service for Project Parity Ledgers (specs/project-parity-ledger.md).
 * Enforces workspace-identity isolation, append-only version history, live source-audit verification,
 * and portable HTML + JSON bundle export.
 */
import { Emitter } from "@orvlet/rpc";
import {
  computeParityCounts,
  normalizeParityStatus,
  replayParityRowsAt,
  resolveParityWorkspaceKey,
  type AppendParityVersionRequest,
  type CreateParityLedgerRequest,
  type ExportParityLedgerRequest,
  type ExportParityLedgerResult,
  type ImportParityLedgerRequest,
  type ParityLedgerChangeEvent,
  type ParityLedgerDiscovery,
  type ParityLedgerSnapshot,
  type ParityLedgerWorkspaceRef,
  type ParityRow,
  type ParityRowChange,
  type ParityVersion,
  type RecordParitySourceAuditRequest,
  type UpsertParityComparatorRequest,
  type VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import type { IParityLedgerService } from "../contract.js";
import { parsePortableBundleJson } from "../domain/bundleCodec.js";
import { buildTemplateSeed, isoDateUTC } from "../domain/templates.js";
import { runExportBundle, runRecordSourceAudit, runVerifySourceAudit } from "./ledgerAuditOperations.js";
import type { ParityLedgerServiceDeps, StoredLedgerData } from "./ports.js";

const DEFAULT_LEDGER_DIR = ".orvlet/parity-ledger";

function defaultIsRemoteIdentity(identity: string): boolean {
  return identity.startsWith("remote:") || identity.includes("://");
}

function nextVersionId(versions: readonly ParityVersion[]): string {
  let maxNum = versions.length;
  for (const v of versions) {
    const m = /^v(\d+)$/i.exec(v.id.trim());
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `v${maxNum + 1}`;
}

export class ParityLedgerService implements IParityLedgerService {
  readonly #store: ParityLedgerServiceDeps["store"];
  readonly #isRemoteIdentity: (identity: string) => boolean;
  readonly #now: () => Date;
  readonly #logger: ParityLedgerServiceDeps["logger"];
  readonly #changed = new Emitter<ParityLedgerChangeEvent>();
  readonly #writes = new Map<string, Promise<unknown>>();
  readonly onDidChangeLedger = this.#changed.event;

  constructor(deps: ParityLedgerServiceDeps) {
    this.#store = deps.store;
    this.#isRemoteIdentity = deps.isRemoteIdentity ?? defaultIsRemoteIdentity;
    this.#now = deps.now ?? (() => new Date());
    this.#logger = deps.logger;
  }

  #assertLocalWorkspace(workspace: ParityLedgerWorkspaceRef): { workspaceKey: string; workspacePath: string } {
    const workspacePath = workspace.workspacePath?.trim();
    if (!workspacePath) {
      throw new Error("A local workspace path is required to access a Project Parity Ledger.");
    }
    const identity = workspace.workspaceIdentity?.trim();
    if (identity && this.#isRemoteIdentity(identity)) {
      throw new Error("Project Parity Ledger requires a local workspace on this Host.");
    }
    return {
      workspaceKey: resolveParityWorkspaceKey({ workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }),
      workspacePath,
    };
  }

  #serialized<T>(workspaceKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.#writes.get(workspaceKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.#writes.set(workspaceKey, next);
    const cleanup = () => {
      if (this.#writes.get(workspaceKey) === next) {
        this.#writes.delete(workspaceKey);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  async #toSnapshot(workspaceKey: string, workspacePath: string, data: StoredLedgerData): Promise<ParityLedgerSnapshot> {
    const gitHead = await this.#store.readGitHead(workspacePath);
    return {
      workspaceKey,
      ledgerDir: data.ledgerDir,
      sourceKind: data.sourceKind,
      meta: data.meta,
      baseRows: data.baseRows,
      versions: data.versions,
      comparators: data.comparators,
      mappings: data.mappings,
      sourceAudits: data.sourceAudits,
      gitHead,
    };
  }

  async discoverLedger(params: { workspace: ParityLedgerWorkspaceRef }): Promise<ParityLedgerDiscovery> {
    const identity = params.workspace.workspaceIdentity?.trim();
    const workspaceKey = resolveParityWorkspaceKey(params.workspace);
    if (identity && this.#isRemoteIdentity(identity)) {
      return {
        found: false,
        workspaceKey,
        ledgerDir: null,
        sourceKind: null,
        dataVersion: null,
        projectName: null,
        rowCount: 0,
        isRemoteUnsupported: true,
      };
    }
    const workspacePath = params.workspace.workspacePath?.trim();
    if (!workspacePath) {
      return {
        found: false,
        workspaceKey,
        ledgerDir: null,
        sourceKind: null,
        dataVersion: null,
        projectName: null,
        rowCount: 0,
      };
    }
    const resolved = await this.#store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
    if (!resolved) {
      return {
        found: false,
        workspaceKey,
        ledgerDir: null,
        sourceKind: null,
        dataVersion: null,
        projectName: null,
        rowCount: 0,
      };
    }
    if (this.#store.discoverLedgerFast) {
      const fast = await this.#store.discoverLedgerFast(workspacePath, resolved.ledgerDir);
      if (fast) {
        return {
          found: true,
          workspaceKey,
          ledgerDir: resolved.ledgerDir,
          sourceKind: resolved.sourceKind,
          dataVersion: fast.dataVersion,
          projectName: fast.projectName,
          rowCount: fast.rowCount,
        };
      }
    }
    const data = await this.#store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
    const latestIdx = Math.max(0, data.versions.length - 1);
    const rows = replayParityRowsAt(data.baseRows, data.versions, latestIdx);
    return {
      found: true,
      workspaceKey,
      ledgerDir: data.ledgerDir,
      sourceKind: data.sourceKind,
      dataVersion: data.versions[latestIdx]?.id ?? "v1",
      projectName: data.meta.projectName,
      rowCount: rows.length,
    };
  }

  async loadLedger(params: { workspace: ParityLedgerWorkspaceRef }): Promise<ParityLedgerSnapshot | null> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    const resolved = await this.#store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
    if (!resolved) return null;
    const data = await this.#store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
    return this.#toSnapshot(workspaceKey, workspacePath, data);
  }

  async createLedger(params: CreateParityLedgerRequest): Promise<ParityLedgerSnapshot> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return this.#serialized(workspaceKey, async () => {
      const targetDir = (params.ledgerDir ?? params.workspace.ledgerDir ?? DEFAULT_LEDGER_DIR).trim() || DEFAULT_LEDGER_DIR;
      const sourceKind: StoredLedgerData["sourceKind"] =
        targetDir === DEFAULT_LEDGER_DIR ? "orvlet-project" : targetDir === "docs/parity-data" ? "docs-parity-data" : "custom";
      const seed = buildTemplateSeed({
        projectName: params.projectName,
        ...(params.subtitle ? { subtitle: params.subtitle } : {}),
        ...(params.description ? { description: params.description } : {}),
        ...(params.ownerLabel ? { ownerLabel: params.ownerLabel } : {}),
        templateId: params.templateId,
        now: this.#now(),
      });
      const stored: StoredLedgerData = {
        ledgerDir: targetDir,
        sourceKind,
        meta: seed.meta,
        baseRows: seed.baseRows,
        versions: seed.versions,
        comparators: seed.comparators,
        mappings: seed.mappings,
        sourceAudits: [],
      };
      await this.#store.writeLedger(workspacePath, stored);
      const versionId = stored.versions[stored.versions.length - 1]?.id ?? "v1";
      this.#logger?.info("Created Project Parity Ledger", { workspaceKey, ledgerDir: targetDir, templateId: params.templateId });
      this.#changed.fire({ workspaceKey, ledgerDir: targetDir, versionId });
      return this.#toSnapshot(workspaceKey, workspacePath, stored);
    });
  }

  async importLedger(params: ImportParityLedgerRequest): Promise<ParityLedgerSnapshot> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return this.#serialized(workspaceKey, async () => {
      const targetDir = (params.ledgerDir ?? params.workspace.ledgerDir ?? DEFAULT_LEDGER_DIR).trim() || DEFAULT_LEDGER_DIR;
      const sourceKind: StoredLedgerData["sourceKind"] =
        targetDir === DEFAULT_LEDGER_DIR ? "orvlet-project" : targetDir === "docs/parity-data" ? "docs-parity-data" : "custom";
      const imported = parsePortableBundleJson(params.bundleJson, {
        ...(params.projectName ? { projectName: params.projectName } : {}),
        ...(params.subtitle ? { subtitle: params.subtitle } : {}),
        ...(params.description ? { description: params.description } : {}),
        now: this.#now(),
      });
      const stored: StoredLedgerData = {
        ledgerDir: targetDir,
        sourceKind,
        ...imported,
      };
      await this.#store.writeLedger(workspacePath, stored);
      const versionId = stored.versions[stored.versions.length - 1]?.id ?? "v1";
      this.#changed.fire({ workspaceKey, ledgerDir: targetDir, versionId });
      return this.#toSnapshot(workspaceKey, workspacePath, stored);
    });
  }

  async appendVersion(params: AppendParityVersionRequest): Promise<ParityLedgerSnapshot> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return this.#serialized(workspaceKey, async () => {
      const resolved = await this.#store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
      if (!resolved) {
        throw new Error("No parity ledger exists in this workspace yet. Create one first.");
      }
      const data = await this.#store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
      const latestIdx = Math.max(0, data.versions.length - 1);
      const currentRows = replayParityRowsAt(data.baseRows, data.versions, latestIdx);
      const added: ParityRow[] = (params.added ?? []).map((row) => ({
        ...row,
        app: row.app.trim() || "General",
        g: row.g.trim() || "core",
        feature: row.feature.trim(),
        what: row.what.trim(),
        status: normalizeParityStatus(row.status),
        evidence: row.evidence.trim(),
      }));
      const changes: ParityRowChange[] = (params.changes ?? []).map((change) => {
        const existing = currentRows[change.i];
        if (!existing) {
          throw new Error(`Cannot update unknown row #${change.i}.`);
        }
        return {
          ...change,
          status: normalizeParityStatus(change.status),
        };
      });
      if (added.length === 0 && changes.length === 0) {
        throw new Error("Version update must add at least one row or modify at least one existing row.");
      }
      const now = this.#now();
      const newId = nextVersionId(data.versions);
      const nextVersion: ParityVersion = {
        id: newId,
        date: isoDateUTC(now),
        title: params.title.trim() || `Ledger update (${newId})`,
        notes: params.notes && params.notes.length > 0 ? params.notes : [],
        ...(added.length > 0 ? { added } : {}),
        changes,
      };
      const updatedVersions = [...data.versions, nextVersion];
      const replayed = replayParityRowsAt(data.baseRows, updatedVersions, updatedVersions.length - 1);
      if (nextVersion.notes.length === 0) {
        const c = computeParityCounts(replayed);
        nextVersion.notes = [
          `${added.length} added, ${changes.length} updated in ${newId}. Totals: ${c.Have} Have, ${c.Partial} Partial, ${c.Missing} Missing, ${c["Blocked on owner"]} Blocked on owner, ${c["Out of scope"]} Out of scope across ${c.total} assessments.`,
        ];
      }
      const knownApps = new Set(data.comparators.map((p) => p.name));
      const nextComparators = [...data.comparators];
      for (const row of added) {
        if (!knownApps.has(row.app)) {
          knownApps.add(row.app);
          nextComparators.push({ name: row.app, group: row.g });
        }
      }
      const updated: StoredLedgerData = {
        ...data,
        meta: { ...data.meta, updatedUTC: now.toISOString() },
        versions: updatedVersions,
        comparators: nextComparators,
      };
      await this.#store.writeLedger(workspacePath, updated);
      this.#changed.fire({ workspaceKey, ledgerDir: updated.ledgerDir, versionId: newId });
      return this.#toSnapshot(workspaceKey, workspacePath, updated);
    });
  }

  async upsertComparator(params: UpsertParityComparatorRequest): Promise<ParityLedgerSnapshot> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return this.#serialized(workspaceKey, async () => {
      const resolved = await this.#store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
      if (!resolved) {
        throw new Error("No parity ledger exists in this workspace yet.");
      }
      const data = await this.#store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
      const name = params.product.name.trim();
      if (!name) throw new Error("Comparator product name is required.");
      const nextComparators = [
        ...data.comparators.filter((p) => p.name !== name),
        { ...params.product, name },
      ].sort((a, b) => a.name.localeCompare(b.name));
      const nextMappings = params.mappings
        ? [...data.mappings.filter((m) => m.app !== name), ...params.mappings.map((m) => ({ ...m, app: name }))]
        : data.mappings;
      const now = this.#now();
      const updated: StoredLedgerData = {
        ...data,
        meta: { ...data.meta, updatedUTC: now.toISOString() },
        comparators: nextComparators,
        mappings: nextMappings,
      };
      await this.#store.writeLedger(workspacePath, updated);
      const versionId = updated.versions[updated.versions.length - 1]?.id ?? "v1";
      this.#changed.fire({ workspaceKey, ledgerDir: updated.ledgerDir, versionId });
      return this.#toSnapshot(workspaceKey, workspacePath, updated);
    });
  }

  async recordSourceAudit(params: RecordParitySourceAuditRequest): Promise<ParityLedgerSnapshot> {
    const { workspaceKey, workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return this.#serialized(workspaceKey, async () => {
      const { updated, versionId } = await runRecordSourceAudit(this.#store, workspacePath, params, this.#now());
      this.#changed.fire({ workspaceKey, ledgerDir: updated.ledgerDir, versionId });
      return this.#toSnapshot(workspaceKey, workspacePath, updated);
    });
  }

  async verifySourceAudit(params: {
    workspace: ParityLedgerWorkspaceRef;
    versionId?: string;
  }): Promise<VerifyParitySourceAuditResult> {
    const { workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return runVerifySourceAudit(this.#store, workspacePath, params.workspace.ledgerDir, params.versionId, this.#now());
  }

  async exportBundle(params: ExportParityLedgerRequest): Promise<ExportParityLedgerResult> {
    const { workspacePath } = this.#assertLocalWorkspace(params.workspace);
    return runExportBundle(this.#store, workspacePath, params, this.#now());
  }

  disposeAll(): void {
    this.#changed.dispose();
  }
}

export function createParityLedgerService(deps: ParityLedgerServiceDeps): ParityLedgerService {
  return new ParityLedgerService(deps);
}
