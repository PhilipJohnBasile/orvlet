// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Append-only live skill listing deltas (specs/skill-catalog-idle-refresh.md, row 3322):
// Replays announced line fingerprints from existing `skills_listing` history attachments and emits
// only newly added or changed lines in a new attachment, keeping leading prompt-cache prefixes intact.

import { createHash } from "node:crypto";
import type { SkillLoadOutcome, SkillMetadata } from "@orvlet/contracts";
import type {
  RuntimeAttachmentEntry,
  RuntimeMessageEntry,
  RuntimeMessageMetadata,
} from "../agent/message-history.js";

export const SKILLS_LISTING_SOURCE = "skills_listing" as const;
export const SKILL_TOOL_NAME = "Skill";
export const SKILL_FINGERPRINT_LENGTH = 16;
export const DEFAULT_SKILL_LISTING_METADATA_BUDGET = 20_000;
const MAX_SKILL_DESCRIPTION_CHARS = 250;

export interface SkillsListingDelta {
  names: string[];
  fingerprints: string[];
}

export type SkillsListingAttachmentMetadata = RuntimeMessageMetadata & {
  source: typeof SKILLS_LISTING_SOURCE;
  skillsListingDelta?: SkillsListingDelta;
};

export type SkillsListingAttachmentEntry = Omit<RuntimeAttachmentEntry, "metadata"> & {
  metadata: SkillsListingAttachmentMetadata;
};

/**
 * Validates and defensively clones persisted or in-memory `skillsListingDelta` metadata.
 * Returns `undefined` for missing or malformed deltas so corrupted/legacy records never pollute
 * the announced fingerprint set.
 */
export function validateSkillsListingDelta(value: unknown): SkillsListingDelta | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as { names?: unknown; fingerprints?: unknown };
  if (!Array.isArray(record.names) || !Array.isArray(record.fingerprints)) return undefined;
  if (record.names.length === 0 || record.names.length !== record.fingerprints.length) {
    return undefined;
  }
  const names: string[] = [];
  const fingerprints: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < record.names.length; index++) {
    const name = record.names[index];
    const fingerprint = record.fingerprints[index];
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      typeof fingerprint !== "string" ||
      fingerprint.length === 0 ||
      seen.has(fingerprint)
    ) {
      return undefined;
    }
    seen.add(fingerprint);
    names.push(name);
    fingerprints.push(fingerprint);
  }
  return { names, fingerprints };
}

/** Replays every valid announced skill-line fingerprint from existing `skills_listing` entries. */
export function extractAnnouncedSkillFingerprints(
  entries: readonly RuntimeMessageEntry[],
): Set<string> {
  const announced = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "attachment" || entry.metadata.source !== SKILLS_LISTING_SOURCE) continue;
    const rawDelta = (entry.metadata as { skillsListingDelta?: unknown }).skillsListingDelta;
    const delta = validateSkillsListingDelta(rawDelta);
    if (!delta) continue;
    for (const fingerprint of delta.fingerprints) {
      announced.add(fingerprint);
    }
  }
  return announced;
}

/**
 * Collects an append-only `skills_listing` attachment containing ONLY skills whose canonical line
 * fingerprint has not yet been announced in `entries`:
 * - Returns `undefined` when `Skill` is not in the offered tool set, `outcome` is empty, or all
 *   current skills are already announced.
 * - Never rewrites earlier `skills_listing` entries (preserving provider prompt-cache prefixes).
 * - Silently omits removed skills; re-adding a skill with identical content produces the same
 *   fingerprint and emits no duplicate announcement.
 * - Fingerprints are computed on the canonical full line before budget truncation so budget
 *   degradation never causes duplicate re-emissions.
 */
export function collectSkillsListingDelta(input: {
  outcome: SkillLoadOutcome | undefined;
  entries: readonly RuntimeMessageEntry[];
  tools: readonly { name: string }[];
  metadataBudget?: number;
}): SkillsListingAttachmentEntry | undefined {
  if (!input.outcome || input.outcome.skills.length === 0) return undefined;
  if (!input.tools.some((tool) => tool.name === SKILL_TOOL_NAME)) return undefined;

  const announced = extractAnnouncedSkillFingerprints(input.entries);
  const pending = sortSkillsForListing(input.outcome.skills)
    .map((skill) => ({
      skill,
      fingerprint: computeSkillLineFingerprint(skill),
    }))
    .filter(({ fingerprint }) => !announced.has(fingerprint));

  if (pending.length === 0) return undefined;

  // Deduplicate identical fingerprints inside one batch so persisted deltas always stay valid.
  const uniqueBatch = [...new Map(pending.map((item) => [item.fingerprint, item])).values()];
  const delta: SkillsListingDelta = {
    names: uniqueBatch.map(({ skill }) => skillListingDisplayName(skill)),
    fingerprints: uniqueBatch.map(({ fingerprint }) => fingerprint),
  };

  return {
    kind: "attachment",
    content: buildSkillsListingContent(
      uniqueBatch.map(({ skill }) => skill),
      input.metadataBudget ?? DEFAULT_SKILL_LISTING_METADATA_BUDGET,
    ),
    metadata: {
      source: SKILLS_LISTING_SOURCE,
      skillsListingDelta: delta,
    },
  };
}

/** Post-compaction delta collector operating on the retained post-compact history segment. */
export function collectPostCompactSkillsListingDelta(input: {
  outcome: SkillLoadOutcome | undefined;
  retainedEntries: readonly RuntimeMessageEntry[];
  tools: readonly { name: string }[];
  metadataBudget?: number;
}): SkillsListingAttachmentEntry | undefined {
  return collectSkillsListingDelta({
    outcome: input.outcome,
    entries: input.retainedEntries,
    tools: input.tools,
    metadataBudget: input.metadataBudget,
  });
}

/** Short SHA-256 fingerprint of a skill's canonical formatted listing line. */
export function computeSkillLineFingerprint(skill: SkillMetadata): string {
  return createHash("sha256")
    .update(formatSkillListingLine(skill, MAX_SKILL_DESCRIPTION_CHARS))
    .digest("hex")
    .slice(0, SKILL_FINGERPRINT_LENGTH);
}

export function sortSkillsForListing(skills: readonly SkillMetadata[]): SkillMetadata[] {
  return [...skills].sort((left, right) =>
    skillListingDisplayName(left).localeCompare(skillListingDisplayName(right)),
  );
}

export function skillListingDisplayName(skill: SkillMetadata): string {
  return skill.qualifiedName ?? skill.name;
}

export function formatSkillListingLine(
  skill: SkillMetadata,
  maxDescriptionChars = MAX_SKILL_DESCRIPTION_CHARS,
): string {
  const description = skill.whenToUse
    ? `${skill.description} - ${skill.whenToUse}`
    : skill.description;
  const trimmed =
    description.length > maxDescriptionChars
      ? `${description.slice(0, maxDescriptionChars - 1)}...`
      : description;
  return `- ${skillListingDisplayName(skill)}: ${trimmed}${bareAliasSuffix(skill)} (file: ${skill.path})`;
}

/** Builds the canonical `skills_listing` body matching `context/sections/skills.ts` byte-for-byte. */
export function buildSkillsListingContent(
  skills: readonly SkillMetadata[],
  budget = DEFAULT_SKILL_LISTING_METADATA_BUDGET,
): string {
  const header = ["The following skills are available for use with the Skill tool:", ""];
  const sorted = sortSkillsForListing(skills);
  const fullLines = sorted.map((skill) => formatSkillListingLine(skill, MAX_SKILL_DESCRIPTION_CHARS));
  const full = [...header, ...fullLines].join("\n");
  if (full.length <= budget) {
    return full;
  }
  const compactLines = sorted.map(
    (skill) => `- ${skillListingDisplayName(skill)}${bareAliasSuffix(skill)} (file: ${skill.path})`,
  );
  return [...header, ...compactLines].join("\n");
}

function bareAliasSuffix(skill: SkillMetadata): string {
  return skill.qualifiedName && skill.qualifiedName !== skill.name
    ? ` (also loadable as ${skill.name})`
    : "";
}
