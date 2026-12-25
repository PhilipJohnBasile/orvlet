// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Runs the spec lint over a SpecIndex (specs/spec-lint.md).
import { type LintEntry, type LintFinding, type LinkRepairPlan, lintSpecEntries, planLinkRepair } from "./lint.js";
import type { SpecIndex } from "./store.js";

async function lintEntries(index: SpecIndex): Promise<LintEntry[]> {
  const records = await index.records();
  const implicit = new Map(records.map((record) => [record.rel, record.implicit]));
  const entries = await index.contentEntries();
  return entries.map((entry) => ({ path: entry.path, content: entry.content, frontmatter: entry.frontmatter, implicit: implicit.get(entry.path) === true }));
}

export async function lintSpecIndex(index: SpecIndex): Promise<LintFinding[]> {
  const entries = await lintEntries(index);
  return lintSpecEntries(entries, await index.graph());
}

export async function planSpecLinkRepair(index: SpecIndex, oldId: string, newId: string): Promise<LinkRepairPlan> {
  return planLinkRepair(await lintEntries(index), await index.graph(), oldId, newId);
}
