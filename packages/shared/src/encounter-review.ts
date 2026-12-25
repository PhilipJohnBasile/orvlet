/* oxlint-disable eslint(max-lines) -- One pure module for the guideline format, units, the timing window, the rule engine and the overall outcome, kept together so the format and its checks cannot drift apart. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Clinician-reviewed encounter feedback (specs/encounter-review.md, row 1535). Pure: the guideline
 * file format, UCUM unit conversion, the encounter timing window, the deterministic review engine and
 * the overall outcome. The Local Host owns the read-only FHIR connector, the review files and the run
 * lifecycle. Nothing here diagnoses, prescribes, orders or changes a record: findings only cite the
 * guideline and the selected record and are advisory for a clinician to decide on.
 */
import { z } from "zod";

export const ENCOUNTER_GUIDELINE_FORMAT = "orvlet-encounter-guideline/1";
export const ENCOUNTER_REVIEW_FORMAT = "orvlet-encounter-review/1";
export const ENCOUNTER_GUIDELINE_MAX_BYTES = 2 * 1024 * 1024;
export const ENCOUNTER_MAX_CONNECTORS = 10;
export const ENCOUNTER_MAX_REVIEWS = 200;
export const ENCOUNTER_MAX_NOTES = 20;
export const ENCOUNTER_MAX_OBSERVATIONS = 200;
export const ENCOUNTER_EXCERPT_MAX_CHARS = 240;
export const ENCOUNTER_DECISION_TEXT_MAX_CHARS = 1_000;
export const ENCOUNTER_MAX_DECISIONS = 400;
/** A value within this fraction of a threshold is reported as moderately uncertain. */
export const ENCOUNTER_NEAR_THRESHOLD = 0.05;
export const ENCOUNTER_DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const ADVISORY_NOTICE =
  "Advisory only. Orvlet does not diagnose, prescribe, order treatment or change the record; a clinician decides.";

/** FHIR `id` syntax (R4: 1–64 of A–Z, a–z, 0–9, '-' and '.'). */
export const FHIR_ID_PATTERN = /^[A-Za-z0-9\-.]{1,64}$/u;

const idText = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/u, "Use 1–64 letters, digits, '.', '_' or '-'.");
const shortText = z.string().trim().min(1).max(200);
const termList = z.array(z.string().trim().min(2).max(80)).min(1).max(20);
const codingSchema = z.object({ system: z.string().trim().min(1).max(200), code: z.string().trim().min(1).max(64) }).strict();

export const NOTE_STATUSES = ["preliminary", "final", "amended", "entered-in-error"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];

const ruleBase = {
  id: idText,
  section: z.string().trim().min(1).max(32),
  checkpoints: z.array(idText).min(1).max(10),
  title: shortText,
  /** The guideline's own wording shown with a concern. */
  advice: z.string().trim().min(1).max(600).optional(),
};
const windowField = { withinMinutesOfStart: z.number().int().positive().max(7 * 24 * 60).optional() };

export const guidelineRuleSchema = z.discriminatedUnion("kind", [
  z.object({ ...ruleBase, ...windowField, kind: z.literal("observation-recorded"), code: codingSchema, display: shortText }).strict(),
  z
    .object({
      ...ruleBase,
      ...windowField,
      kind: z.literal("observation-in-range"),
      code: codingSchema,
      display: shortText,
      unit: z.string().trim().min(1).max(32),
      low: z.number().finite().optional(),
      high: z.number().finite().optional(),
    })
    .strict(),
  z.object({ ...ruleBase, kind: z.literal("note-documents"), anyOf: termList }).strict(),
  z.object({ ...ruleBase, kind: z.literal("note-term-requires"), whenAnyOf: termList, requireAnyOf: termList }).strict(),
]);
export type GuidelineRule = z.infer<typeof guidelineRuleSchema>;

export const guidelineFileSchema = z
  .object({
    format: z.literal(ENCOUNTER_GUIDELINE_FORMAT),
    id: idText,
    version: z.string().trim().min(1).max(32),
    title: shortText,
    citation: z.string().trim().min(1).max(400),
    sections: z.array(z.object({ id: z.string().trim().min(1).max(32), title: shortText, text: z.string().trim().min(1).max(4_000) }).strict()).min(1).max(50),
    checkpoints: z.array(z.object({ id: idText, title: shortText, noteStatuses: z.array(z.enum(NOTE_STATUSES)).min(1).max(4).optional() }).strict()).min(1).max(10),
    rules: z.array(guidelineRuleSchema).min(1).max(50),
  })
  .strict();
export type GuidelineFile = z.infer<typeof guidelineFileSchema>;

export class GuidelineFormatError extends Error {}

/** Parses and cross-checks a guideline file; the error names the first problem's path. */
export function parseGuideline(text: string): GuidelineFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new GuidelineFormatError("The guideline file is not valid JSON.");
  }
  const parsed = guidelineFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new GuidelineFormatError(`The guideline file is not valid at ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const guideline = parsed.data;
  const sections = new Set<string>();
  for (const section of guideline.sections) {
    if (sections.has(section.id)) throw new GuidelineFormatError(`Section ${section.id} appears twice.`);
    sections.add(section.id);
  }
  const checkpoints = new Set<string>();
  for (const checkpoint of guideline.checkpoints) {
    if (checkpoints.has(checkpoint.id)) throw new GuidelineFormatError(`Checkpoint ${checkpoint.id} appears twice.`);
    checkpoints.add(checkpoint.id);
  }
  const rules = new Set<string>();
  for (const rule of guideline.rules) {
    if (rules.has(rule.id)) throw new GuidelineFormatError(`Rule ${rule.id} appears twice.`);
    rules.add(rule.id);
    if (!sections.has(rule.section)) throw new GuidelineFormatError(`Rule ${rule.id} cites section ${rule.section}, which the guideline does not have.`);
    for (const checkpoint of rule.checkpoints) {
      if (!checkpoints.has(checkpoint)) throw new GuidelineFormatError(`Rule ${rule.id} names checkpoint ${checkpoint}, which the guideline does not have.`);
    }
    if (rule.kind === "observation-in-range") {
      if (rule.low === undefined && rule.high === undefined) throw new GuidelineFormatError(`Rule ${rule.id} needs low, high or both.`);
      if (rule.low !== undefined && rule.high !== undefined && rule.low > rule.high) throw new GuidelineFormatError(`Rule ${rule.id} has low above high.`);
      if (!canonicalUnit(rule.unit)) throw new GuidelineFormatError(`Rule ${rule.id} uses unit ${rule.unit}, which Orvlet cannot compare.`);
    }
  }
  return guideline;
}

/** The rules that run at a checkpoint. */
export function rulesAtCheckpoint(guideline: GuidelineFile, checkpointId: string): GuidelineRule[] {
  return guideline.rules.filter((rule) => rule.checkpoints.includes(checkpointId));
}

/** The observation codes a checkpoint needs, so the connector asks only for those. */
export function observationCodesAtCheckpoint(guideline: GuidelineFile, checkpointId: string): Array<{ system: string; code: string }> {
  const seen = new Map<string, { system: string; code: string }>();
  for (const rule of rulesAtCheckpoint(guideline, checkpointId)) {
    if (rule.kind === "observation-recorded" || rule.kind === "observation-in-range") seen.set(`${rule.code.system}|${rule.code.code}`, rule.code);
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------------------------
// Units (UCUM, a small fixed table)

type Dimension = "pressure" | "mass" | "temperature" | "rate" | "percent" | "mass-concentration" | "molar-concentration";
const UNIT_TABLE: Record<string, { canonical: string; dimension: Dimension }> = {
  "mm[Hg]": { canonical: "mm[Hg]", dimension: "pressure" },
  mmHg: { canonical: "mm[Hg]", dimension: "pressure" },
  kg: { canonical: "kg", dimension: "mass" },
  g: { canonical: "g", dimension: "mass" },
  "[lb_av]": { canonical: "[lb_av]", dimension: "mass" },
  lb: { canonical: "[lb_av]", dimension: "mass" },
  Cel: { canonical: "Cel", dimension: "temperature" },
  "°C": { canonical: "Cel", dimension: "temperature" },
  "[degF]": { canonical: "[degF]", dimension: "temperature" },
  "°F": { canonical: "[degF]", dimension: "temperature" },
  "/min": { canonical: "/min", dimension: "rate" },
  "{beats}/min": { canonical: "/min", dimension: "rate" },
  "beats/min": { canonical: "/min", dimension: "rate" },
  "{breaths}/min": { canonical: "/min", dimension: "rate" },
  "%": { canonical: "%", dimension: "percent" },
  "mg/dL": { canonical: "mg/dL", dimension: "mass-concentration" },
  "mmol/L": { canonical: "mmol/L", dimension: "molar-concentration" },
};

export function canonicalUnit(unit: string | undefined): string | null {
  return unit ? (UNIT_TABLE[unit.trim()]?.canonical ?? null) : null;
}

/** Converts a value between units of the table; null when the units are unknown or not comparable. */
export function convertUnit(value: number, from: string | undefined, to: string): number | null {
  const source = from ? UNIT_TABLE[from.trim()] : undefined;
  const target = UNIT_TABLE[to.trim()];
  if (!source || !target || source.dimension !== target.dimension) return null;
  if (source.canonical === target.canonical) return value;
  if (source.dimension === "mass") {
    const toKg: Record<string, number> = { kg: 1, g: 0.001, "[lb_av]": 0.45359237 };
    return (value * toKg[source.canonical]!) / toKg[target.canonical]!;
  }
  if (source.dimension === "temperature") {
    return source.canonical === "[degF]" ? ((value - 32) * 5) / 9 : (value * 9) / 5 + 32;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The snapshot the engine reviews (built by the Local Host from the selected resources)

export interface SnapshotNote {
  /** `DocumentReference/n1/_history/3` */
  reference: string;
  title: string;
  docStatus?: string;
  date?: string;
  /** Plain text of the note; null when the server gave no inline text. */
  text: string | null;
}

export interface SnapshotObservation {
  reference: string;
  codes: Array<{ system?: string; code?: string; display?: string }>;
  display?: string;
  status?: string;
  value?: number;
  unit?: string;
  effective?: string;
}

export interface EncounterSnapshot {
  patient: { reference: string; display?: string };
  encounter: { reference: string; start?: string; end?: string; status?: string };
  notes: SnapshotNote[];
  observations: SnapshotObservation[];
}

// ---------------------------------------------------------------------------------------------
// Findings

export const FINDING_OUTCOMES = ["concern", "met", "not-applicable", "not-checked"] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];
export const FINDING_OUTCOME_LABELS: Record<FindingOutcome, string> = {
  concern: "Concern",
  met: "Met",
  "not-applicable": "Not applicable",
  "not-checked": "Not checked",
};
export type UncertaintyLevel = "low" | "moderate" | "high";

export interface FindingEvidence {
  reference: string;
  kind: "observation" | "note";
  /** "162 mm[Hg] at 2026-10-01T10:05:00Z" or a note excerpt; withheld (null) while access is revoked. */
  text: string | null;
}

export interface EncounterFinding {
  id: string;
  ruleId: string;
  title: string;
  outcome: FindingOutcome;
  message: string;
  advice?: string;
  guideline: { id: string; version: string; sectionId: string; sectionTitle: string; excerpt: string };
  evidence: FindingEvidence[];
  uncertainty: { level: UncertaintyLevel; reasons: string[] };
}

export type ReviewOutcome = "concerns" | "incomplete" | "no-concerns-found";
export const REVIEW_OUTCOME_LABELS: Record<ReviewOutcome, string> = {
  concerns: "Concerns to review",
  incomplete: "Incomplete: some checks could not run",
  "no-concerns-found": "No concerns found by these checks",
};

/** Never a green safety result: missing or failed checks make the review incomplete. */
export function reviewOutcome(findings: readonly EncounterFinding[]): ReviewOutcome {
  if (findings.some((finding) => finding.outcome === "concern")) return "concerns";
  if (findings.length === 0 || findings.some((finding) => finding.outcome === "not-checked")) return "incomplete";
  return "no-concerns-found";
}

export function reviewOutcomeSentence(findings: readonly EncounterFinding[]): string {
  const outcome = reviewOutcome(findings);
  const notChecked = findings.filter((finding) => finding.outcome === "not-checked").length;
  if (outcome === "concerns") {
    const concerns = findings.filter((finding) => finding.outcome === "concern").length;
    return `${concerns} concern${concerns === 1 ? "" : "s"} for a clinician to review${notChecked ? `; ${notChecked} check${notChecked === 1 ? "" : "s"} could not run` : ""}.`;
  }
  if (outcome === "incomplete") return findings.length ? `${notChecked} check${notChecked === 1 ? "" : "s"} could not run, so this review is incomplete.` : "No check ran, so this review is incomplete.";
  return `No concerns found by ${findings.length} check${findings.length === 1 ? "" : "s"}. This is advisory and is not a safety assessment.`;
}

const excerptOf = (text: string, max = ENCOUNTER_EXCERPT_MAX_CHARS) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/** The encounter window for observations, or the reason it cannot be determined. */
export function timingWindow(encounter: EncounterSnapshot["encounter"], withinMinutesOfStart?: number): { start: number; end: number } | { reason: string } {
  const start = parseTime(encounter.start);
  if (start === null) return { reason: `${encounter.reference} has no start time, so the timing window is unknown.` };
  let end = parseTime(encounter.end) ?? start + ENCOUNTER_DEFAULT_WINDOW_MS;
  if (withinMinutesOfStart !== undefined) end = Math.min(end, start + withinMinutesOfStart * 60_000);
  return { start, end };
}

const foldText = (value: string) => value.normalize("NFKC").toLowerCase();
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const NEGATIONS = ["no", "not", "denies", "denied", "without", "negative for"];

interface TermMatch {
  note: SnapshotNote;
  term: string;
  excerpt: string;
  negated: boolean;
}

function findTerm(notes: readonly SnapshotNote[], terms: readonly string[]): TermMatch | null {
  for (const note of notes) {
    if (note.text === null) continue;
    const folded = foldText(note.text);
    for (const term of terms) {
      const match = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(foldText(term))}(?=$|[^\\p{L}\\p{N}])`, "u").exec(folded);
      if (!match) continue;
      const at = match.index + match[1]!.length;
      const before = folded.slice(Math.max(0, at - 30), at);
      const negated = NEGATIONS.some((word) => new RegExp(`(^|[^\\p{L}])${escapeRegExp(word)}\\s+(\\S+\\s+){0,2}$`, "u").test(before));
      const from = Math.max(0, at - 80);
      const excerpt = `${from > 0 ? "…" : ""}${note.text.slice(from, at + term.length + 120).replace(/\s+/gu, " ").trim()}`;
      return { note, term, excerpt: excerptOf(excerpt), negated };
    }
  }
  return null;
}

function hasCode(observation: SnapshotObservation, code: { system: string; code: string }): boolean {
  return observation.codes.some((coding) => coding.system === code.system && coding.code === code.code);
}

function observationText(observation: SnapshotObservation): string {
  const value = observation.value === undefined ? "no value" : `${observation.value} ${observation.unit ?? "(no unit)"}`;
  return `${observation.display ?? "Observation"}: ${value} at ${observation.effective ?? "an unknown time"}${observation.status ? ` (${observation.status})` : ""}`;
}

function levelOf(reasons: readonly string[], high: boolean): UncertaintyLevel {
  if (high) return "high";
  return reasons.length ? "moderate" : "low";
}

/** Runs the checkpoint's rules over the snapshot. Deterministic and pure. */
export function reviewEncounter(snapshot: EncounterSnapshot, guideline: GuidelineFile, checkpointId: string): EncounterFinding[] {
  const checkpoint = guideline.checkpoints.find((entry) => entry.id === checkpointId);
  if (!checkpoint) throw new GuidelineFormatError(`The guideline has no checkpoint ${checkpointId}.`);
  const noteGaps = snapshot.notes.filter((note) => note.text === null).map((note) => `${note.reference} has no inline text and was not read.`);
  return rulesAtCheckpoint(guideline, checkpointId).map((rule) => {
    const section = guideline.sections.find((entry) => entry.id === rule.section)!;
    const base = {
      id: `f-${rule.id}`,
      ruleId: rule.id,
      title: rule.title,
      ...(rule.advice ? { advice: rule.advice } : {}),
      guideline: { id: guideline.id, version: guideline.version, sectionId: section.id, sectionTitle: section.title, excerpt: excerptOf(section.text) },
    };
    const finish = (outcome: FindingOutcome, message: string, evidence: FindingEvidence[], reasons: string[], high = false): EncounterFinding => ({
      ...base,
      outcome,
      message,
      evidence,
      uncertainty: { level: outcome === "not-checked" ? "high" : levelOf(reasons, high), reasons },
    });

    if (rule.kind === "observation-recorded" || rule.kind === "observation-in-range") {
      const window = timingWindow(snapshot.encounter, rule.withinMinutesOfStart);
      if ("reason" in window) return finish("not-checked", window.reason, [], [window.reason]);
      const coded = snapshot.observations.filter((observation) => hasCode(observation, rule.code));
      const reasons: string[] = [];
      const untimed = coded.filter((observation) => parseTime(observation.effective) === null);
      if (untimed.length) reasons.push(`${untimed.length} ${rule.display} reading${untimed.length === 1 ? " has" : "s have"} no time and ${untimed.length === 1 ? "was" : "were"} not used.`);
      const outside = coded.filter((observation) => {
        const time = parseTime(observation.effective);
        return time !== null && (time < window.start || time > window.end);
      });
      if (outside.length) reasons.push(`${outside.length} ${rule.display} reading${outside.length === 1 ? " is" : "s are"} outside the timing window.`);
      const inWindow = coded
        .filter((observation) => {
          const time = parseTime(observation.effective);
          return time !== null && time >= window.start && time <= window.end;
        })
        .sort((left, right) => parseTime(right.effective)! - parseTime(left.effective)!);
      const windowText = `between ${new Date(window.start).toISOString()} and ${new Date(window.end).toISOString()}`;
      if (rule.kind === "observation-recorded") {
        if (!inWindow.length) return finish("concern", `No ${rule.display} is recorded for this encounter ${windowText}.`, [], [...reasons, "Only observations linked to this encounter were read."]);
        const latest = inWindow[0]!;
        if (latest.status && !["final", "amended", "corrected"].includes(latest.status)) reasons.push(`The latest reading is ${latest.status}.`);
        return finish("met", `${rule.display} is recorded ${windowText}.`, [{ reference: latest.reference, kind: "observation", text: observationText(latest) }], reasons);
      }
      if (!inWindow.length) return finish("not-checked", `No ${rule.display} with a time ${windowText}, so the range could not be checked.`, [], reasons);
      const latest = inWindow[0]!;
      if (latest.value === undefined) return finish("not-checked", `The latest ${rule.display} has no numeric value.`, [{ reference: latest.reference, kind: "observation", text: observationText(latest) }], reasons);
      const value = convertUnit(latest.value, latest.unit, rule.unit);
      if (value === null) {
        const reason = `${latest.reference} is in ${latest.unit ?? "no unit"}, which cannot be compared with ${rule.unit}.`;
        return finish("not-checked", reason, [{ reference: latest.reference, kind: "observation", text: observationText(latest) }], [...reasons, reason]);
      }
      if (latest.status && !["final", "amended", "corrected"].includes(latest.status)) reasons.push(`The latest reading is ${latest.status}.`);
      const shown = Math.round(value * 10) / 10;
      const converted = canonicalUnit(latest.unit) !== canonicalUnit(rule.unit) ? ` (converted from ${latest.value} ${latest.unit})` : "";
      for (const threshold of [rule.low, rule.high]) {
        if (threshold !== undefined && Math.abs(value - threshold) <= Math.abs(threshold) * ENCOUNTER_NEAR_THRESHOLD) {
          reasons.push(`${shown} ${rule.unit} is within ${ENCOUNTER_NEAR_THRESHOLD * 100} % of the threshold ${threshold} ${rule.unit}.`);
        }
      }
      const outOfRange = (candidate: number | null) => candidate !== null && ((rule.low !== undefined && candidate < rule.low) || (rule.high !== undefined && candidate > rule.high));
      const states = new Set(inWindow.map((observation) => (observation.value === undefined ? "unknown" : outOfRange(convertUnit(observation.value, observation.unit, rule.unit)) ? "out" : "in")));
      if (states.size > 1) reasons.push(`${inWindow.length} readings in the window disagree; the latest was used.`);
      const range = rule.low !== undefined && rule.high !== undefined ? `${rule.low}–${rule.high} ${rule.unit}` : rule.low !== undefined ? `at least ${rule.low} ${rule.unit}` : `at most ${rule.high} ${rule.unit}`;
      const evidence: FindingEvidence[] = [{ reference: latest.reference, kind: "observation", text: observationText(latest) }];
      if (outOfRange(value)) return finish("concern", `The latest ${rule.display} is ${shown} ${rule.unit}${converted}, outside the guideline range ${range}.`, evidence, reasons);
      return finish("met", `The latest ${rule.display} is ${shown} ${rule.unit}${converted}, within ${range}.`, evidence, reasons);
    }

    const readable = snapshot.notes.filter((note) => note.text !== null);
    if (!readable.length) return finish("not-checked", "No selected note has readable text.", [], noteGaps.length ? noteGaps : ["No note was selected."]);
    const wordingReason = "Matched by wording only; the meaning in context is not interpreted.";
    if (rule.kind === "note-documents") {
      const match = findTerm(readable, rule.anyOf);
      if (!match) {
        return finish("concern", `The selected notes do not mention ${rule.anyOf.map((term) => `"${term}"`).join(" or ")}.`, [], [...noteGaps, "It may be documented in a note that was not selected."]);
      }
      const reasons = [...noteGaps, wordingReason];
      if (match.negated) reasons.push(`"${match.term}" appears after a negation.`);
      return finish("met", `${match.note.reference} mentions "${match.term}".`, [{ reference: match.note.reference, kind: "note", text: match.excerpt }], reasons, match.negated);
    }
    const trigger = findTerm(readable, rule.whenAnyOf);
    if (!trigger) return finish("not-applicable", `The selected notes do not mention ${rule.whenAnyOf.map((term) => `"${term}"`).join(" or ")}.`, [], [...noteGaps]);
    const triggerEvidence: FindingEvidence = { reference: trigger.note.reference, kind: "note", text: trigger.excerpt };
    const reasons = [...noteGaps, wordingReason];
    if (trigger.negated) reasons.push(`"${trigger.term}" appears after a negation.`);
    const required = findTerm(readable, rule.requireAnyOf);
    if (!required) {
      return finish("concern", `${trigger.note.reference} mentions "${trigger.term}" but the selected notes do not mention ${rule.requireAnyOf.map((term) => `"${term}"`).join(" or ")}.`, [triggerEvidence], reasons, trigger.negated);
    }
    if (required.negated) reasons.push(`"${required.term}" appears after a negation.`);
    return finish("met", `"${trigger.term}" is mentioned and so is "${required.term}".`, [triggerEvidence, { reference: required.note.reference, kind: "note", text: required.excerpt }], reasons, trigger.negated || required.negated);
  });
}

// ---------------------------------------------------------------------------------------------
// Review file (owned by the Local Host)

export const REVIEW_STATUSES = ["running", "complete", "failed", "cancelled", "revoked"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const QUARANTINE_REASONS = ["stale", "duplicate", "concurrent-edit", "guideline-changed"] as const;
export type QuarantineReason = (typeof QUARANTINE_REASONS)[number];
export const QUARANTINE_LABELS: Record<QuarantineReason, string> = {
  stale: "The record changed after this review",
  duplicate: "Duplicate of an earlier review of the same revision",
  "concurrent-edit": "The record changed while this review ran",
  "guideline-changed": "The guideline file changed after this review",
};
export const DECISION_ACTIONS = ["acknowledge", "correct", "dismiss"] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];
export const DECISION_LABELS: Record<DecisionAction, string> = { acknowledge: "Acknowledged", correct: "Corrected", dismiss: "Dismissed" };

const evidenceSchema = z.object({ reference: z.string(), kind: z.enum(["observation", "note"]), text: z.string().nullable() }).strict();
export const encounterFindingSchema = z
  .object({
    id: z.string(),
    ruleId: z.string(),
    title: z.string(),
    outcome: z.enum(FINDING_OUTCOMES),
    message: z.string(),
    advice: z.string().optional(),
    guideline: z.object({ id: z.string(), version: z.string(), sectionId: z.string(), sectionTitle: z.string(), excerpt: z.string() }).strict(),
    evidence: z.array(evidenceSchema),
    uncertainty: z.object({ level: z.enum(["low", "moderate", "high"]), reasons: z.array(z.string()) }).strict(),
  })
  .strict();

export const reviewFileSchema = z
  .object({
    format: z.literal(ENCOUNTER_REVIEW_FORMAT),
    id: z.string().regex(/^review-[0-9a-f]{16}$/u),
    workspaceKey: z.string().min(1),
    createdAt: z.number(),
    updatedAt: z.number(),
    connector: z.object({ id: z.string(), title: z.string(), baseUrl: z.string() }).strict(),
    patient: z.object({ reference: z.string(), display: z.string().optional() }).strict(),
    encounter: z.object({ reference: z.string(), start: z.string().optional(), end: z.string().optional(), status: z.string().optional() }).strict(),
    noteRefs: z.array(z.string()).max(ENCOUNTER_MAX_NOTES),
    guideline: z.object({ path: z.string(), sha256: z.string(), id: z.string(), version: z.string(), title: z.string(), citation: z.string(), checkpointId: z.string(), checkpointTitle: z.string(), codes: z.array(z.object({ system: z.string(), code: z.string() }).strict()) }).strict(),
    status: z.enum(REVIEW_STATUSES),
    failure: z.string().optional(),
    revision: z.object({ key: z.string(), parts: z.array(z.string()) }).strict().optional(),
    excluded: z.array(z.object({ reference: z.string(), reason: z.string() }).strict()),
    quarantine: z.object({ reason: z.enum(QUARANTINE_REASONS), detail: z.string(), at: z.number(), duplicateOf: z.string().optional() }).strict().optional(),
    findings: z.array(encounterFindingSchema),
    decisions: z
      .array(
        z
          .object({
            id: z.string(),
            findingId: z.string(),
            action: z.enum(DECISION_ACTIONS),
            text: z.string().optional(),
            revisionKey: z.string(),
            at: z.number(),
          })
          .strict(),
      )
      .max(ENCOUNTER_MAX_DECISIONS),
    lastCheck: z.object({ at: z.number(), result: z.enum(["current", "changed", "unreachable"]), detail: z.string().optional() }).strict().optional(),
  })
  .strict();
export type EncounterReviewFile = z.infer<typeof reviewFileSchema>;
export type EncounterDecision = EncounterReviewFile["decisions"][number];

/** The latest decision per finding (later decisions supersede earlier ones; history is kept). */
export function currentDecisions(decisions: readonly EncounterDecision[]): Record<string, EncounterDecision> {
  const current: Record<string, EncounterDecision> = {};
  for (const decision of decisions) current[decision.findingId] = decision;
  return current;
}

/** Revision parts differ: which references were added, removed or changed. */
export function revisionDifference(before: readonly string[], after: readonly string[]): string[] {
  const split = (part: string) => {
    const at = part.indexOf("/_history/");
    return at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + "/_history/".length)];
  };
  const left = new Map(before.map((part) => split(part) as [string, string]));
  const right = new Map(after.map((part) => split(part) as [string, string]));
  const changes: string[] = [];
  for (const [reference, version] of right) {
    if (!left.has(reference)) changes.push(`${reference} was added`);
    else if (left.get(reference) !== version) changes.push(`${reference} changed from version ${left.get(reference)} to ${version}`);
  }
  for (const reference of left.keys()) if (!right.has(reference)) changes.push(`${reference} is no longer present`);
  return changes;
}
