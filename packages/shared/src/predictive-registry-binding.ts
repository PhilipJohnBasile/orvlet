/**
 * Catalog binding for the predictive registry (row 1595,
 * specs/predictive-router-and-harness-rows1594-1596.md, "Catalog binding"): lets a qualified
 * receipt entry describe the catalog refs that serve exactly its measured artifact. Pure.
 */
import { adaptiveModelKey, type AdaptiveModelRef } from "./adaptive-routing.js";
import { z } from "zod";
import type { CapabilityRegistryEntry } from "./predictive-routing.js";

/** The catalog forms an entry may bind to (derived by the qualification gate, never configured). */
export const catalogBindingsSchema = z
  .array(
    z
      .object({
        providerFamily: z.string().trim().min(1).max(200),
        modelId: z.string().trim().min(1).max(400),
      })
      .strict(),
  )
  .min(1)
  .max(8);

function providerInFamily(providerId: string, family: string): boolean {
  if (providerId === family) return true;
  if (!providerId.startsWith(`${family}-`)) return false;
  return /^[0-9]+$/u.test(providerId.slice(family.length + 1));
}

/**
 * Binds registry entries to the live candidates (row 1595, "Catalog binding"): an entry whose own
 * ref is a candidate is kept; otherwise each candidate matching one of its `catalogBindings`
 * gets a copy of the entry under the candidate's ref. Entries are applied in order through
 * `buildCapabilityRegistry`, so an entry stated directly for a candidate (inline entries come
 * first in the merged registry) is never replaced by a bound copy. Never adds a candidate.
 */
export function bindRegistryToCandidates(
  entries: readonly CapabilityRegistryEntry[],
  candidates: readonly AdaptiveModelRef[],
): CapabilityRegistryEntry[] {
  const direct = new Set(entries.map((entry) => adaptiveModelKey(entry.model)));
  const out: CapabilityRegistryEntry[] = [];
  const bound = new Set<string>();
  for (const entry of entries) {
    out.push(entry);
    for (const binding of entry.catalogBindings ?? []) {
      for (const candidate of candidates) {
        const key = adaptiveModelKey(candidate);
        if (direct.has(key) || bound.has(key)) continue;
        if (candidate.modelId !== binding.modelId) continue;
        if (!providerInFamily(candidate.providerId, binding.providerFamily)) continue;
        bound.add(key);
        out.push({
          ...entry,
          model: { providerId: candidate.providerId, modelId: candidate.modelId },
        });
      }
    }
  }
  return out;
}
