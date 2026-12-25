/**
 * Domain judgment packs on demand (row 2968, specs/judgment-packs.md): the judgment canons an earlier project by the
 * same author ships (core, fullstack, security and more; MIT, owner-authored, NOTICE.md), as data for
 * `@orvlet/shared/soul-canons`. A pack is loaded when it is asked for: `loadJudgmentPack` publishes its soul version
 * (idempotent, immutable) and can mount it on a project. Nothing is loaded or mounted unless asked.
 */
import { GraphMemory, type GraphNode } from "./graph-memory.js";
import { CORE_PACK } from "./judgment-pack-data/core.js";
import { FULLSTACK_PACK } from "./judgment-pack-data/fullstack.js";
import { SECURITY_PACK } from "./judgment-pack-data/security.js";
import type { JudgmentPack } from "./judgment-pack-types.js";
import { createSoul, mountSoul, publishSoulVersion } from "./soul-canons.js";

export type { JudgmentPack } from "./judgment-pack-types.js";

export const JUDGMENT_PACKS: readonly JudgmentPack[] = [
  CORE_PACK,
  FULLSTACK_PACK,
  SECURITY_PACK,
];

export interface PackListing { slug: string; name: string; description: string; version: string; modules: number; criteria: number; evidenceRequired: number; loaded: boolean }

export function listJudgmentPacks(graph: GraphMemory): PackListing[] {
  return JUDGMENT_PACKS.map((pack) => {
    const criteria = pack.canon.modules.flatMap((module) => module.criteria ?? []);
    return {
      slug: pack.slug, name: pack.name, description: pack.description, version: pack.version, modules: pack.canon.modules.length, criteria: criteria.length,
      evidenceRequired: criteria.filter((criterion) => criterion.evidenceRequired === true).length, loaded: graph.getNode(`soul:${pack.slug}@${pack.version}`) !== null,
    };
  });
}

/** Loads a pack's soul version into the brain (a no-op when it is already there) and, when asked, mounts it on a target. */
export function loadJudgmentPack(graph: GraphMemory, slug: string, options: { mountOn?: string; required?: boolean } = {}): { version: GraphNode; created: boolean; mounted: boolean } {
  const pack = JUDGMENT_PACKS.find((candidate) => candidate.slug === slug);
  if (!pack) throw new Error(`unknown judgment pack: ${slug} (available: ${JUDGMENT_PACKS.map((entry) => entry.slug).join(", ")})`);
  createSoul(graph, pack.slug, pack.name, { description: pack.description, writer: "system" });
  const { node, created } = publishSoulVersion(graph, pack.slug, pack.version, pack.canon, { writer: "system" });
  if (options.mountOn) mountSoul(graph, options.mountOn, pack.slug, { version: pack.version, required: options.required !== false, writer: "system" });
  return { version: node, created, mounted: Boolean(options.mountOn) };
}
