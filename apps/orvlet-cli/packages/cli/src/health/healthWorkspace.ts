// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The health workspace owner (specs/health-record-timeline.md): one private JSON store, imports with
// provenance, corrections beside the original, per-chat grants and deletion.
import { stat, readFile, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  DomainError, cliStoreRoot, readJsonFile, recordedFileStatus, sha256File, shortId, writeJsonFile, type FileStatus,
} from "../domain-workspace/store.js";
import { importAppleHealth } from "./healthImportApple.js";
import { importCcda } from "./healthImportCcda.js";
import { importFhir } from "./healthImportFhir.js";
import {
  HEALTH_CATEGORIES, buildTimeline, currentFieldValue, emptyHealthStore, grantedItems, groupEntries,
  type CorrectionField, type HealthCategory, type HealthSource, type HealthSourceKind, type HealthStore, type TimelineItem,
} from "./healthModel.js";

const MAX_APPLE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_CLINICAL_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES_PER_IMPORT = 500_000;
const ACCESS_LOG_LIMIT = 500;

export function healthStorePath(env: NodeJS.ProcessEnv): string {
  return join(cliStoreRoot(env), "health", "workspace.json");
}

async function detectKind(path: string): Promise<HealthSourceKind> {
  const handle = await readFile(path, { encoding: "utf8", flag: "r" }).catch(() => {
    throw new DomainError("not_found", `The file ${path} could not be read.`);
  });
  const head = handle.slice(0, 4096);
  if (/<HealthData\b/u.test(head) || /<!DOCTYPE HealthData/u.test(head)) return "apple-health";
  if (/<ClinicalDocument\b/u.test(head)) return "ccda";
  if (/^\s*\{/u.test(head) && /"resourceType"/u.test(handle.slice(0, 1 << 20))) return "fhir";
  throw new DomainError("invalid_input", "The file is not an Apple Health export.xml, a FHIR JSON file or a C-CDA document.");
}

export class HealthWorkspace {
  private constructor(
    readonly path: string,
    private store: HealthStore,
  ) {}

  static async open(env: NodeJS.ProcessEnv): Promise<HealthWorkspace> {
    const path = healthStorePath(env);
    return new HealthWorkspace(path, await readJsonFile(path, emptyHealthStore));
  }

  private async save(): Promise<void> {
    await writeJsonFile(this.path, this.store);
  }

  get data(): Readonly<HealthStore> {
    return this.store;
  }

  async importFile(file: string): Promise<HealthSource> {
    const path = resolve(file);
    const info = await stat(path).catch(() => {
      throw new DomainError("not_found", `The file ${path} could not be read.`);
    });
    if (!info.isFile()) throw new DomainError("invalid_input", `${path} is not a regular file.`);
    const sha256 = await sha256File(path);
    const existing = this.store.sources.find((s) => s.sha256 === sha256);
    if (existing) throw new DomainError("conflict", `This file is already imported as ${existing.id} (${existing.fileName}).`);
    const kind = info.size > MAX_CLINICAL_BYTES ? "apple-health" : await detectKind(path);
    if (info.size > (kind === "apple-health" ? MAX_APPLE_BYTES : MAX_CLINICAL_BYTES)) {
      throw new DomainError("invalid_input", `${path} is too large to import.`);
    }
    let parsed;
    try {
      parsed = kind === "apple-health"
        ? await importAppleHealth(path, MAX_ENTRIES_PER_IMPORT)
        : kind === "fhir" ? importFhir(await readFile(path, "utf8")) : importCcda(await readFile(path, "utf8"));
    } catch (error) {
      throw new DomainError("invalid_input", error instanceof Error ? error.message : String(error));
    }
    const id = shortId("src", `${sha256}`);
    const source: HealthSource = {
      id, kind, fileName: basename(path), path, sha256, bytes: info.size, importedAt: new Date().toISOString(),
      entryCount: parsed.entries.length, skipped: parsed.skipped,
    };
    this.store.sources.push(source);
    for (const draft of parsed.entries) this.store.entries.push({ ...draft, id: shortId("h", `${id}#${draft.locator}`), sourceId: id });
    await this.save();
    return source;
  }

  async sourceStatuses(): Promise<(HealthSource & { status: FileStatus })[]> {
    return await Promise.all(this.store.sources.map(async (s) => ({ ...s, status: await recordedFileStatus(s.path, s.sha256) })));
  }

  timeline(filter: { from?: string; to?: string; category?: string; includeExcluded?: boolean }): TimelineItem[] {
    return buildTimeline(this.store, { includeExcluded: filter.includeExcluded === true }).filter(
      (item) =>
        (!filter.category || item.category === filter.category) &&
        (!filter.from || item.effective.slice(0, 10) >= filter.from) &&
        (!filter.to || item.effective.slice(0, 10) <= filter.to),
    );
  }

  item(id: string): TimelineItem {
    const found = buildTimeline(this.store, { includeExcluded: true }).find((i) => i.id === id || i.provenance.some((p) => p.entryId === id));
    if (!found) throw new DomainError("not_found", `There is no timeline item ${id}.`);
    return found;
  }

  history(id: string) {
    return this.store.corrections[this.item(id).id] ?? [];
  }

  async correct(id: string, field: CorrectionField, to: string, reason: string): Promise<TimelineItem> {
    if (!reason.trim()) throw new DomainError("invalid_input", "A correction needs --reason.");
    if (field === "effective" && Number.isNaN(Date.parse(to))) throw new DomainError("invalid_input", "--to must be an ISO date or date-time.");
    const item = this.item(id);
    (this.store.corrections[item.id] ??= []).push({ kind: "correct", field, from: currentFieldValue(item, field), to, reason, at: new Date().toISOString() });
    await this.save();
    return this.item(item.id);
  }

  async revert(id: string, field: CorrectionField): Promise<TimelineItem> {
    const item = this.item(id);
    if (!item.corrected.includes(field)) throw new DomainError("invalid_input", `${field} of ${item.id} is not corrected.`);
    (this.store.corrections[item.id] ??= []).push({ kind: "revert", field, at: new Date().toISOString() });
    await this.save();
    return this.item(item.id);
  }

  async setExcluded(id: string, excluded: boolean, reason: string): Promise<TimelineItem> {
    if (excluded && !reason.trim()) throw new DomainError("invalid_input", "Excluding an item needs --reason.");
    const item = this.item(id);
    (this.store.corrections[item.id] ??= []).push({ kind: excluded ? "exclude" : "include", ...(reason ? { reason } : {}), at: new Date().toISOString() });
    await this.save();
    return this.item(item.id);
  }

  async grant(taskId: string, categories: string[]) {
    if (!taskId.trim()) throw new DomainError("invalid_input", "grant needs a chat (task) id.");
    const unknown = categories.filter((c) => !(HEALTH_CATEGORIES as readonly string[]).includes(c));
    if (unknown.length) throw new DomainError("invalid_input", `Unknown categories: ${unknown.join(", ")}. Known: ${HEALTH_CATEGORIES.join(", ")}.`);
    const at = new Date().toISOString();
    for (const g of this.store.grants) if (g.taskId === taskId && g.revokedAt === null) g.revokedAt = at;
    const grant = { taskId, categories: categories as HealthCategory[], grantedAt: at, revokedAt: null };
    this.store.grants.push(grant);
    await this.save();
    return grant;
  }

  async revoke(taskId: string): Promise<number> {
    const at = new Date().toISOString();
    let n = 0;
    for (const g of this.store.grants) if (g.taskId === taskId && g.revokedAt === null) {
      g.revokedAt = at;
      n += 1;
    }
    if (n === 0) throw new DomainError("not_found", `The chat ${taskId} has no active grant.`);
    await this.save();
    return n;
  }

  /** Rule 5: the granted items for one chat, logged; refused without an active grant. */
  async readForChat(taskId: string, purpose: "context" | "ask"): Promise<TimelineItem[]> {
    const items = grantedItems(this.store, taskId);
    if (!items) {
      throw new DomainError("permission", `This chat (${taskId}) has no permission to read health records. Grant it with: orvlet health grant ${taskId}`);
    }
    this.store.accessLog.push({ taskId, at: new Date().toISOString(), items: items.length, purpose });
    this.store.accessLog = this.store.accessLog.slice(-ACCESS_LOG_LIMIT);
    await this.save();
    return items;
  }

  /** Rule 7: removes a source, its entries and the corrections only it supported. */
  async deleteSource(sourceId: string): Promise<{ entries: number; correctionsMoved: number; correctionsRemoved: number }> {
    const source = this.store.sources.find((s) => s.id === sourceId);
    if (!source) throw new DomainError("not_found", `There is no source ${sourceId}.`);
    let moved = 0;
    let removed = 0;
    for (const group of groupEntries(this.store.entries)) {
      const primary = group[0]!;
      if (primary.sourceId !== sourceId || !this.store.corrections[primary.id]) continue;
      const survivor = group.find((e) => e.sourceId !== sourceId);
      if (survivor) {
        this.store.corrections[survivor.id] = [...(this.store.corrections[survivor.id] ?? []), ...this.store.corrections[primary.id]!];
        moved += 1;
      } else removed += 1;
      delete this.store.corrections[primary.id];
    }
    const before = this.store.entries.length;
    this.store.entries = this.store.entries.filter((e) => e.sourceId !== sourceId);
    this.store.sources = this.store.sources.filter((s) => s.id !== sourceId);
    await this.save();
    return { entries: before - this.store.entries.length, correctionsMoved: moved, correctionsRemoved: removed };
  }

  async deleteAll(): Promise<void> {
    await rm(this.path, { force: true });
    this.store = emptyHealthStore();
  }
}
