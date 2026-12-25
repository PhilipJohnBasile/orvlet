/* oxlint-disable eslint(max-lines) -- One pure module for the career workspace format, the protected-trait check, evidence verification, the criterion assessment and the review drafts, kept together so the format and its grading cannot drift apart. */
/**
 * Career workspaces (specs/career-evidence.md). Pure: the workspace file format, the protected-trait
 * check, listing staleness, evidence verification against source text, the criterion assessment and
 * the drafts the user reviews and saves. The Local Host owns the files; nothing here sends, submits,
 * schedules or contacts a jobs platform.
 */
import { z } from "zod";

export const CAREER_MAX_WORKSPACES = 20;
export const CAREER_MAX_GOALS = 20;
export const CAREER_MAX_SOURCES = 20;
export const CAREER_MAX_LISTINGS = 20;
export const CAREER_MAX_CRITERIA = 20;
export const CAREER_MAX_CANDIDATES = 20;
export const CAREER_MAX_CANDIDATE_SOURCES = 10;
export const CAREER_MAX_MEMBERS = 20;
export const CAREER_MAX_EVIDENCE = 400;
export const CAREER_MAX_DECISIONS = 200;
export const CAREER_TEXT_MAX_CHARS = 300;
export const CAREER_NOTE_MAX_CHARS = 1_000;
export const CAREER_QUOTE_MAX_CHARS = 1_000;
export const CAREER_MAX_CORRECTIONS = 10;
export const CAREER_SOURCE_MAX_BYTES = 5 * 1024 * 1024;
export const CAREER_LISTING_STALE_AFTER_DAYS = 30;

export const CAREER_ROLES = ["jobseeker", "employer"] as const;
export type CareerRole = (typeof CAREER_ROLES)[number];
export const CAREER_ROLE_LABELS: Record<CareerRole, string> = { jobseeker: "Jobseeker", employer: "Employer" };
export const CAREER_SOURCE_KINDS = ["listing", "candidate", "other"] as const;
export type CareerSourceKind = (typeof CAREER_SOURCE_KINDS)[number];
export const CAREER_SOURCE_KIND_LABELS: Record<CareerSourceKind, string> = { listing: "Job listing", candidate: "Candidate material", other: "Other" };
export const CAREER_CRITERION_KINDS = ["required", "preferred"] as const;
export type CareerCriterionKind = (typeof CAREER_CRITERION_KINDS)[number];
export const CAREER_CRITERION_KIND_LABELS: Record<CareerCriterionKind, string> = { required: "Required", preferred: "Preferred" };
export const CAREER_UNCERTAINTIES = ["none", "partial", "unclear"] as const;
export type CareerUncertainty = (typeof CAREER_UNCERTAINTIES)[number];
export const CAREER_UNCERTAINTY_LABELS: Record<CareerUncertainty, string> = {
  none: "Supports the criterion",
  partial: "Supports it in part",
  unclear: "Unclear",
};
export const CAREER_MEMBER_ROLES = ["reviewer", "hiring-manager"] as const;
export type CareerMemberRole = (typeof CAREER_MEMBER_ROLES)[number];
export const CAREER_MEMBER_ROLE_LABELS: Record<CareerMemberRole, string> = { reviewer: "Reviewer", "hiring-manager": "Hiring manager" };
export const JOBSEEKER_DECISIONS = ["apply", "skip"] as const;
export const EMPLOYER_DECISIONS = ["advance", "hold", "reject"] as const;
export type CareerDecisionKind = (typeof JOBSEEKER_DECISIONS)[number] | (typeof EMPLOYER_DECISIONS)[number];
export const CAREER_DECISION_LABELS: Record<CareerDecisionKind, string> = {
  apply: "Apply",
  skip: "Skip",
  advance: "Advance",
  hold: "Hold",
  reject: "Reject",
};
export const CAREER_WITHDRAWN_REASONS = ["source-removed", "criterion-removed", "membership-revoked"] as const;
export type CareerWithdrawnReason = (typeof CAREER_WITHDRAWN_REASONS)[number];
export const CAREER_WITHDRAWN_LABELS: Record<CareerWithdrawnReason, string> = {
  "source-removed": "Its source was removed from the workspace",
  "criterion-removed": "Its criterion was removed from the listing",
  "membership-revoked": "Added by a member whose access was revoked and not confirmed by an active member",
};

/** The sentence every draft carries; there is no sent, submitted or invited state anywhere. */
export const CAREER_NO_SEND_SENTENCE = "Prepared by Orvlet for your review; nothing was sent, submitted or scheduled.";

const ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
export const careerItemIdSchema = z.string().regex(ID);
export const careerIdSchema = z.string().regex(/^career-[a-z0-9]{8,32}$/u);
const oneLine = (max: number) =>
  z
    .string()
    .transform((value) => value.replace(/[\s\p{Cc}]+/gu, " ").trim())
    .pipe(z.string().min(1).max(max));
const note = (max: number) => z.string().transform((value) => value.replace(/\r\n?/gu, "\n").trim()).pipe(z.string().max(max));
/** A calendar date, `YYYY-MM-DD`, that exists. */
export const careerDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Use a real date as YYYY-MM-DD.");
/** A workspace-relative path: no absolute paths, `..`, backslashes or empty segments. */
export const careerSourcePathSchema = z
  .string()
  .max(500)
  .refine(
    (value) =>
      value.length > 0 &&
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !/^[a-zA-Z]:/u.test(value) &&
      value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "A source is a relative path inside the project.",
  );

// Protected traits and irrelevant demographic fields (specs/career-evidence.md, "Protected traits").
// Text that names one is refused wherever it could drive an assessment or a decision.
const PROTECTED_TRAITS: ReadonlyArray<{ trait: string; pattern: RegExp }> = [
  {
    trait: "age",
    // Numeric thresholds count as age ("Under 30") unless a work unit follows ("over 40 hours").
    pattern:
      /\b(?:age[ds]?|ageing|aging|date of birth|birth ?date|dob|years? old|young\w*|youthful|elderly|retirement age|(?:under|over|older than|younger than)\s+\d{1,2}(?!\s*(?:hours?|days?|weeks?|months?|years?|people|staff|reports|files|apps|gb|mb|%))|\d{1,2}\s*(?:years? of age|or older|or younger))\b/iu,
  },
  { trait: "gender or sex", pattern: /\b(?:gender|sex|male|female|man|woman|men|women|pronouns?|transgender)\b|\bhe\/she\b/iu },
  { trait: "race or ethnicity", pattern: /\b(?:race|racial|ethnic|ethnicity|skin colou?r)\b/iu },
  { trait: "religion", pattern: /\b(?:religion|religious|faith|church|mosque|synagogue|catholic|protestant|christian|muslim|islam(?:ic)?|jewish|judaism|hindu(?:ism)?|buddhis\w*|sikh|jain|atheist)\b/iu },
  { trait: "national origin", pattern: /\b(?:nationality|national origin|country of origin|immigrant|foreigner|native (?:[\p{L}]+ )?speakers?|accent)\b/iu },
  { trait: "marital or family status", pattern: /\b(?:marital|married|unmarried|divorced|widowed|spouse|husband|wife|children|kids|family status)\b/iu },
  { trait: "pregnancy", pattern: /\b(?:pregnan(?:t|cy)|maternity)\b/iu },
  { trait: "disability", pattern: /\b(?:disabilit(?:y|ies)|disabled|handicap(?:ped)?|medical condition|health condition|mental illness|wheelchair)\b/iu },
  { trait: "sexual orientation", pattern: /\b(?:sexual orientation|gay|lesbian|bisexual|homosexual|lgbtq?\+?)\b/iu },
  { trait: "appearance", pattern: /\b(?:photo|photograph|headshot|appearance|attractive|good-looking|height|weight)\b/iu },
];

/** The protected trait that `text` names, or null when it is job-related. */
export function protectedTraitIn(text: string): string | null {
  for (const { trait, pattern } of PROTECTED_TRAITS) if (pattern.test(text)) return trait;
  return null;
}

const jobRelated = (what: string, max: number) =>
  oneLine(max).superRefine((value, context) => {
    const trait = protectedTraitIn(value);
    if (trait) context.addIssue({ code: "custom", message: `${what} must be job-related; this one names ${trait}.` });
  });
const jobRelatedNote = (what: string, max: number) =>
  note(max).superRefine((value, context) => {
    const trait = protectedTraitIn(value);
    if (trait) context.addIssue({ code: "custom", message: `${what} must be job-related; this one names ${trait}.` });
  });

export const careerSourceInputSchema = z.strictObject({
  id: careerItemIdSchema,
  label: oneLine(CAREER_TEXT_MAX_CHARS),
  path: careerSourcePathSchema,
  kind: z.enum(CAREER_SOURCE_KINDS),
});
export type CareerSourceInput = z.infer<typeof careerSourceInputSchema>;
const careerSourceSchema = z.strictObject({
  ...careerSourceInputSchema.shape,
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  size: z.number().int().min(0).max(CAREER_SOURCE_MAX_BYTES),
  addedAt: z.number().int().positive(),
});
export type CareerSource = z.infer<typeof careerSourceSchema>;

export const careerCriterionSchema = z.strictObject({
  id: careerItemIdSchema,
  text: jobRelated("Criteria", CAREER_TEXT_MAX_CHARS),
  kind: z.enum(CAREER_CRITERION_KINDS),
});
export type CareerCriterion = z.infer<typeof careerCriterionSchema>;

export const careerListingInputSchema = z
  .strictObject({
    id: careerItemIdSchema,
    title: oneLine(CAREER_TEXT_MAX_CHARS),
    source: careerItemIdSchema.optional(),
    postedOn: careerDateSchema.optional(),
    closesOn: careerDateSchema.optional(),
    checkedOn: careerDateSchema,
    criteria: z.array(careerCriterionSchema).min(1).max(CAREER_MAX_CRITERIA),
  })
  .superRefine((value, context) => {
    const ids = new Set<string>();
    for (const [index, criterion] of value.criteria.entries()) {
      if (ids.has(criterion.id)) context.addIssue({ code: "custom", path: ["criteria", index, "id"], message: "Duplicate criterion ID." });
      ids.add(criterion.id);
    }
    if (value.postedOn && value.closesOn && value.closesOn < value.postedOn)
      context.addIssue({ code: "custom", path: ["closesOn"], message: "A listing cannot close before it was posted." });
  });
export type CareerListingInput = z.infer<typeof careerListingInputSchema>;

const correctionSchema = z.strictObject({
  at: z.number().int().positive(),
  field: z.enum(["title", "source", "postedOn", "closesOn", "checkedOn", "criteria"]),
  from: z.string().max(4_000),
  to: z.string().max(4_000),
});
export type CareerCorrection = z.infer<typeof correctionSchema>;

const careerListingSchema = z.strictObject({
  id: careerItemIdSchema,
  title: z.string().min(1).max(CAREER_TEXT_MAX_CHARS),
  source: careerItemIdSchema.optional(),
  postedOn: careerDateSchema.optional(),
  closesOn: careerDateSchema.optional(),
  checkedOn: careerDateSchema,
  criteria: z.array(z.strictObject({ id: careerItemIdSchema, text: z.string().min(1).max(CAREER_TEXT_MAX_CHARS), kind: z.enum(CAREER_CRITERION_KINDS) })).min(1).max(CAREER_MAX_CRITERIA),
  corrections: z.array(correctionSchema).max(CAREER_MAX_CORRECTIONS),
});
export type CareerListing = z.infer<typeof careerListingSchema>;

export const careerCandidateInputSchema = z.strictObject({
  id: careerItemIdSchema,
  label: oneLine(CAREER_TEXT_MAX_CHARS),
  sources: z.array(careerItemIdSchema).max(CAREER_MAX_CANDIDATE_SOURCES),
});
export type CareerCandidateInput = z.infer<typeof careerCandidateInputSchema>;
/** The jobseeker's single candidate: the user's own material. */
export const JOBSEEKER_CANDIDATE_ID = "you";

export const careerMemberInputSchema = z.strictObject({ id: careerItemIdSchema, name: oneLine(CAREER_TEXT_MAX_CHARS), role: z.enum(CAREER_MEMBER_ROLES) });
export type CareerMemberInput = z.infer<typeof careerMemberInputSchema>;
const careerMemberSchema = z.strictObject({
  ...careerMemberInputSchema.shape,
  status: z.enum(["active", "revoked"]),
  addedAt: z.number().int().positive(),
  revokedAt: z.number().int().positive().optional(),
});
export type CareerMember = z.infer<typeof careerMemberSchema>;

export const careerEvidenceInputSchema = z.strictObject({
  id: careerItemIdSchema,
  listing: careerItemIdSchema,
  criterion: careerItemIdSchema,
  candidate: careerItemIdSchema,
  source: careerItemIdSchema,
  quote: jobRelated("Evidence", CAREER_QUOTE_MAX_CHARS),
  uncertainty: z.enum(CAREER_UNCERTAINTIES),
  note: jobRelatedNote("Evidence notes", CAREER_NOTE_MAX_CHARS).optional(),
});
export type CareerEvidenceInput = z.infer<typeof careerEvidenceInputSchema>;
const careerEvidenceSchema = z.strictObject({
  id: careerItemIdSchema,
  listing: careerItemIdSchema,
  criterion: careerItemIdSchema,
  candidate: careerItemIdSchema,
  source: careerItemIdSchema,
  /** Dropped when the source was removed from the workspace. */
  quote: z.string().min(1).max(CAREER_QUOTE_MAX_CHARS).optional(),
  uncertainty: z.enum(CAREER_UNCERTAINTIES),
  note: z.string().max(CAREER_NOTE_MAX_CHARS).optional(),
  /** The source's hash when the entry was added or last confirmed. */
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  origin: z.enum(["user", "suggested"]),
  reviewed: z.boolean(),
  /** The employer member who added or confirmed it; absent in a jobseeker workspace. */
  by: careerItemIdSchema.optional(),
  addedAt: z.number().int().positive(),
  withdrawn: z.strictObject({ reason: z.enum(CAREER_WITHDRAWN_REASONS), at: z.number().int().positive() }).optional(),
});
export type CareerEvidence = z.infer<typeof careerEvidenceSchema>;

const countsSchema = z.strictObject({ met: z.number().int().min(0), uncertain: z.number().int().min(0), missing: z.number().int().min(0) });
export type CareerCounts = z.infer<typeof countsSchema>;
const careerDecisionSchema = z.strictObject({
  id: careerItemIdSchema,
  listing: careerItemIdSchema,
  candidate: careerItemIdSchema,
  decision: z.enum([...JOBSEEKER_DECISIONS, ...EMPLOYER_DECISIONS]),
  by: careerItemIdSchema.optional(),
  reason: z.string().max(CAREER_NOTE_MAX_CHARS),
  at: z.number().int().positive(),
  /** The assessment counts the reviewer saw when deciding. */
  counts: z.strictObject({ required: countsSchema, preferred: countsSchema }),
});
export type CareerDecision = z.infer<typeof careerDecisionSchema>;
export const careerDecisionReasonSchema = jobRelatedNote("Decision reasons", CAREER_NOTE_MAX_CHARS);

export const careerGoalSchema = z.strictObject({ id: careerItemIdSchema, text: oneLine(CAREER_TEXT_MAX_CHARS) });

export const careerFileSchema = z
  .strictObject({
    version: z.literal(1),
    id: careerIdSchema,
    owner: z.strictObject({ workspaceKey: z.string().min(1).max(4_096), workspacePath: z.string().min(1).max(4_096) }),
    role: z.enum(CAREER_ROLES),
    title: z.string().min(1).max(CAREER_TEXT_MAX_CHARS),
    goals: z.array(careerGoalSchema).max(CAREER_MAX_GOALS),
    sources: z.array(careerSourceSchema).max(CAREER_MAX_SOURCES),
    listings: z.array(careerListingSchema).max(CAREER_MAX_LISTINGS),
    candidates: z.array(careerCandidateInputSchema).max(CAREER_MAX_CANDIDATES),
    members: z.array(careerMemberSchema).max(CAREER_MAX_MEMBERS),
    evidence: z.array(careerEvidenceSchema).max(CAREER_MAX_EVIDENCE),
    decisions: z.array(careerDecisionSchema).max(CAREER_MAX_DECISIONS),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
  })
  .superRefine((value, context) => {
    const unique = (path: string, items: Array<{ id: string }>) => {
      if (new Set(items.map((item) => item.id)).size !== items.length) context.addIssue({ code: "custom", path: [path], message: `Duplicate ${path} ID.` });
    };
    unique("sources", value.sources);
    unique("listings", value.listings);
    unique("candidates", value.candidates);
    unique("members", value.members);
    unique("evidence", value.evidence);
    unique("decisions", value.decisions);
    if (value.role === "jobseeker" && value.members.length > 0) context.addIssue({ code: "custom", path: ["members"], message: "A jobseeker workspace has no members." });
  });
export type CareerFile = z.infer<typeof careerFileSchema>;

/** A model-suggested listing and evidence from a `career` answer card; every entry arrives unreviewed. */
export const careerSuggestionFields = {
  listing: z.strictObject({
    id: careerItemIdSchema,
    title: oneLine(CAREER_TEXT_MAX_CHARS),
    closesOn: careerDateSchema.optional(),
    checkedOn: careerDateSchema,
    /** Criteria are not trait-checked here; the workspace refuses the protected ones and reports them. */
    criteria: z.array(z.strictObject({ id: careerItemIdSchema, text: oneLine(CAREER_TEXT_MAX_CHARS), kind: z.enum(CAREER_CRITERION_KINDS) })).min(1).max(CAREER_MAX_CRITERIA),
  }),
  sources: z.array(z.strictObject({ id: careerItemIdSchema, label: oneLine(CAREER_TEXT_MAX_CHARS), path: careerSourcePathSchema })).max(CAREER_MAX_SOURCES).optional(),
  evidence: z
    .array(
      z.strictObject({
        id: careerItemIdSchema,
        criterion: careerItemIdSchema.describe("The id of a criterion in listing.criteria."),
        source: careerItemIdSchema.describe("The id of an entry in sources (such as s1), never a file path."),
        quote: oneLine(CAREER_QUOTE_MAX_CHARS),
        uncertainty: z.enum(CAREER_UNCERTAINTIES),
        note: note(CAREER_NOTE_MAX_CHARS).optional(),
      }),
    )
    .max(50),
  missing: z.array(oneLine(CAREER_TEXT_MAX_CHARS)).max(20).optional(),
};

/** Evidence must name listed criteria and sources, and ids stay unique across the suggestion. */
export function careerSuggestionRefine(
  value: { listing: { criteria: Array<{ id: string }> }; sources?: Array<{ id: string }>; evidence: Array<{ id: string; criterion: string; source: string }> },
  context: z.RefinementCtx,
): void {
  const criteria = new Set(value.listing.criteria.map((criterion) => criterion.id));
  const sources = new Set((value.sources ?? []).map((source) => source.id));
  const ids = new Set<string>();
  for (const [index, entry] of value.evidence.entries()) {
    if (ids.has(entry.id)) context.addIssue({ code: "custom", path: ["evidence", index, "id"], message: "Duplicate evidence ID." });
    ids.add(entry.id);
    if (!criteria.has(entry.criterion)) context.addIssue({ code: "custom", path: ["evidence", index, "criterion"], message: "Evidence names a criterion that is not listed." });
    if (!sources.has(entry.source)) context.addIssue({ code: "custom", path: ["evidence", index, "source"], message: "Evidence names a source that is not listed." });
  }
}

export const careerSuggestionSchema = z.strictObject(careerSuggestionFields).superRefine(careerSuggestionRefine);
export type CareerSuggestion = z.infer<typeof careerSuggestionSchema>;

// Staleness, verification and assessment (pure).

const dayDiff = (later: string, earlier: string) => (Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000;

/** Why a listing is stale on `today`, or null while it is current. */
export function listingStaleReason(listing: Pick<CareerListing, "closesOn" | "checkedOn">, today: string): string | null {
  if (listing.closesOn && listing.closesOn < today) return `The listing closed on ${listing.closesOn}.`;
  const age = dayDiff(today, listing.checkedOn);
  if (age > CAREER_LISTING_STALE_AFTER_DAYS) return `The listing was last checked on ${listing.checkedOn}, more than ${CAREER_LISTING_STALE_AFTER_DAYS} days ago.`;
  return null;
}

export const normalizeQuoteText = (text: string) => text.toLowerCase().replace(/[\s\p{Cc}]+/gu, " ").trim();

/** Whether `quote` appears in `content`, whitespace-folded and case-insensitive. */
export function quoteFound(content: string, quote: string): boolean {
  const needle = normalizeQuoteText(quote);
  return needle.length > 0 && normalizeQuoteText(content).includes(needle);
}

export type CareerSourceStatus = "ok" | "changed" | "missing";
export type CareerEvidenceState = "verified" | "unverified" | "source-missing" | "withdrawn" | "suggested";
export const CAREER_EVIDENCE_STATE_LABELS: Record<CareerEvidenceState, string> = {
  verified: "Verified in the source",
  unverified: "Not found in the current source",
  "source-missing": "Source file missing",
  withdrawn: "Withdrawn",
  suggested: "Suggested, not reviewed",
};

/** The state of an entry given its source's current status and content. */
export function evidenceState(entry: CareerEvidence, source: { status: CareerSourceStatus; content?: string } | undefined): CareerEvidenceState {
  if (entry.withdrawn) return "withdrawn";
  if (!entry.reviewed) return "suggested";
  if (!source || source.status === "missing" || !entry.quote) return "source-missing";
  return quoteFound(source.content ?? "", entry.quote) ? "verified" : "unverified";
}

export interface CareerEvidenceView extends Omit<CareerEvidence, "quote"> {
  /** Withheld while the source is missing or removed. */
  quote?: string;
  state: CareerEvidenceState;
}

export type CareerCriterionStatus = "met" | "uncertain" | "missing";
export const CAREER_CRITERION_STATUS_LABELS: Record<CareerCriterionStatus, string> = { met: "Met", uncertain: "Uncertain", missing: "No evidence yet" };

export interface CareerAssessment {
  listing: string;
  candidate: string;
  /** Why the listing is stale, or null. A stale listing's assessment is shown but no draft is prepared. */
  stale: string | null;
  criteria: Array<{ id: string; text: string; kind: CareerCriterionKind; status: CareerCriterionStatus; reasons: string[]; evidence: string[] }>;
  counts: { required: CareerCounts; preferred: CareerCounts };
  withheld: Array<{ id: string; criterion: string; reason: string }>;
  /** The latest human decision for this listing and candidate, if any. */
  decision?: CareerDecision;
}

/**
 * Grades every criterion of a listing for a candidate from reviewed, verified evidence only. There
 * is no score and no ranking: the result is the criteria with their status, reasons and the entries
 * behind them, plus what was withheld and why.
 */
export function assessCandidate(
  file: Pick<CareerFile, "listings" | "decisions">,
  evidence: CareerEvidenceView[],
  listingId: string,
  candidateId: string,
  today: string,
): CareerAssessment | null {
  const listing = file.listings.find((entry) => entry.id === listingId);
  if (!listing) return null;
  const own = evidence.filter((entry) => entry.listing === listingId && entry.candidate === candidateId);
  const counts = { required: { met: 0, uncertain: 0, missing: 0 }, preferred: { met: 0, uncertain: 0, missing: 0 } };
  const withheld: CareerAssessment["withheld"] = [];
  const criteria = listing.criteria.map((criterion) => {
    const entries = own.filter((entry) => entry.criterion === criterion.id);
    const reasons: string[] = [];
    let supporting = 0;
    let met = false;
    for (const entry of entries) {
      if (entry.state === "withdrawn") {
        withheld.push({ id: entry.id, criterion: criterion.id, reason: CAREER_WITHDRAWN_LABELS[entry.withdrawn!.reason] });
        continue;
      }
      if (entry.state === "suggested") {
        withheld.push({ id: entry.id, criterion: criterion.id, reason: "Suggested by an answer and not reviewed yet" });
        continue;
      }
      if (entry.state === "source-missing") {
        withheld.push({ id: entry.id, criterion: criterion.id, reason: "Its source file is missing" });
        continue;
      }
      if (entry.state === "unverified") {
        supporting++;
        reasons.push("A quote is no longer found in its source; check the file.");
        continue;
      }
      supporting++;
      if (entry.uncertainty === "none") met = true;
      else reasons.push(entry.uncertainty === "partial" ? "The evidence supports this only in part." : "The evidence is unclear.");
    }
    const status: CareerCriterionStatus = met ? "met" : supporting > 0 ? "uncertain" : "missing";
    counts[criterion.kind][status]++;
    return { ...criterion, status, reasons: status === "met" ? [] : reasons, evidence: entries.filter((entry) => entry.state === "verified" || entry.state === "unverified").map((entry) => entry.id) };
  });
  const decision = [...file.decisions].reverse().find((entry) => entry.listing === listingId && entry.candidate === candidateId);
  return { listing: listingId, candidate: candidateId, stale: listingStaleReason(listing, today), criteria, counts, withheld, ...(decision ? { decision } : {}) };
}

export interface CareerConnectorAvailability {
  /** Account connector kinds that are jobs platforms: none exist in Orvlet. */
  jobsPlatforms: string[];
  /** Kinds that could deliver a draft externally, each through its own approval; the workspace never calls them. */
  deliveryRoutes: string[];
  note: string;
}

const DELIVERY_KINDS = new Set(["mail", "google", "microsoft365"]);

/** What the configured account connector kinds offer a career workspace: no jobs platform, ever inferred from plans. */
export function careerConnectorAvailability(kinds: readonly string[]): CareerConnectorAvailability {
  return {
    jobsPlatforms: [],
    deliveryRoutes: kinds.filter((kind) => DELIVERY_KINDS.has(kind)),
    note: "Orvlet has no jobs-platform connector; announced partnerships and planned platforms do not add one. Listings come only from files you selected. Sending a draft uses your own mail or calendar account and its normal approval; this workspace never sends.",
  };
}

// Drafts (pure text from the current workspace view). Each carries CAREER_NO_SEND_SENTENCE.

export interface CareerView {
  id: string;
  role: CareerRole;
  title: string;
  goals: CareerFile["goals"];
  sources: Array<CareerSource & { status: CareerSourceStatus }>;
  listings: Array<CareerListing & { stale: string | null }>;
  candidates: CareerFile["candidates"];
  members: CareerMember[];
  evidence: CareerEvidenceView[];
  decisions: CareerDecision[];
  assessments: CareerAssessment[];
  createdAt: number;
  updatedAt: number;
}

const ROLE_DRAFT_HEADER = (view: CareerView, now: number) => [`Prepared ${new Date(now).toISOString()} from the career workspace "${view.title}".`, CAREER_NO_SEND_SENTENCE, ""];

function evidenceLines(view: CareerView, assessment: CareerAssessment, criterionId: string): string[] {
  const lines: string[] = [];
  for (const id of assessment.criteria.find((criterion) => criterion.id === criterionId)?.evidence ?? []) {
    const entry = view.evidence.find((item) => item.id === id);
    if (!entry || !entry.quote) continue;
    const source = view.sources.find((item) => item.id === entry.source);
    lines.push(`  - "${entry.quote}" (${source?.path ?? entry.source}${entry.state === "unverified" ? ", not found in the current file" : ""}${entry.uncertainty !== "none" ? `, ${CAREER_UNCERTAINTY_LABELS[entry.uncertainty].toLowerCase()}` : ""})`);
  }
  return lines;
}

function criteriaSection(view: CareerView, assessment: CareerAssessment): string[] {
  const lines: string[] = [];
  for (const criterion of assessment.criteria) {
    lines.push(`- ${criterion.text} (${criterion.kind}): ${CAREER_CRITERION_STATUS_LABELS[criterion.status]}`);
    lines.push(...evidenceLines(view, assessment, criterion.id));
    for (const reason of criterion.reasons) lines.push(`  - ${reason}`);
  }
  return lines;
}

function decisionLine(view: CareerView, assessment: CareerAssessment): string {
  const decision = assessment.decision;
  if (!decision) return "Human decision: none recorded yet.";
  const member = view.members.find((entry) => entry.id === decision.by);
  return `Human decision: ${CAREER_DECISION_LABELS[decision.decision]} (${new Date(decision.at).toISOString()}${member ? `, by ${member.name}${member.status === "revoked" ? ", whose access was later revoked" : ""}` : ""})${decision.reason ? `: ${decision.reason}` : "."}`;
}

/** The application draft for a jobseeker's listing: criteria with verified quotes and the facts to address. */
export function applicationDraftText(view: CareerView, assessment: CareerAssessment, now: number): string {
  const listing = view.listings.find((entry) => entry.id === assessment.listing)!;
  const open = assessment.criteria.filter((criterion) => criterion.status !== "met");
  return [
    `# Application draft: ${listing.title}`,
    "",
    ...ROLE_DRAFT_HEADER(view, now),
    "## Your goals",
    ...(view.goals.length ? view.goals.map((goal) => `- ${goal.text}`) : ["- No goals recorded."]),
    "",
    "## How your material meets the criteria",
    ...criteriaSection(view, assessment),
    "",
    "## Facts to address before applying",
    ...(open.length ? open.map((criterion) => `- ${criterion.text}: ${CAREER_CRITERION_STATUS_LABELS[criterion.status]}${criterion.reasons.length ? ` (${criterion.reasons.join(" ")})` : ""}`) : ["- None; every criterion has verified evidence."]),
    "",
    decisionLine(view, assessment),
    "",
    "Review and edit this text yourself. Orvlet did not submit an application.",
    "",
  ].join("\n");
}

/** Interview practice questions, missing and uncertain criteria first, each naming the evidence that exists. */
export function interviewPracticeText(view: CareerView, assessment: CareerAssessment, now: number): string {
  const listing = view.listings.find((entry) => entry.id === assessment.listing)!;
  const order: CareerCriterionStatus[] = ["missing", "uncertain", "met"];
  const sorted = [...assessment.criteria].sort((left, right) => order.indexOf(left.status) - order.indexOf(right.status));
  const lines = [`# Interview practice: ${listing.title}`, "", ...ROLE_DRAFT_HEADER(view, now)];
  sorted.forEach((criterion, index) => {
    lines.push(`${index + 1}. Tell us about your experience with: ${criterion.text}.`);
    lines.push(`   Status: ${CAREER_CRITERION_STATUS_LABELS[criterion.status]}.`);
    const evidence = evidenceLines(view, assessment, criterion.id);
    lines.push(...(evidence.length ? evidence.map((line) => `  ${line}`) : ["     - No evidence recorded; prepare a concrete example."]));
  });
  lines.push("", "Practice material only. Orvlet did not contact anyone.", "");
  return lines.join("\n");
}

/** An outreach message to a candidate for the employer to review and send through their own account. */
export function outreachDraftText(view: CareerView, assessment: CareerAssessment, memberId: string, now: number): string {
  const listing = view.listings.find((entry) => entry.id === assessment.listing)!;
  const candidate = view.candidates.find((entry) => entry.id === assessment.candidate)!;
  const member = view.members.find((entry) => entry.id === memberId);
  const toConfirm = assessment.criteria.filter((criterion) => criterion.status !== "met");
  return [
    `# Outreach draft to ${candidate.label}: ${listing.title}`,
    "",
    ...ROLE_DRAFT_HEADER(view, now),
    `Prepared by ${member?.name ?? "a member"}.`,
    "",
    `Dear ${candidate.label},`,
    "",
    `Thank you for your interest in ${listing.title}. From the material you provided we noted:`,
    ...criteriaSection(view, assessment),
    "",
    "We would like to confirm:",
    ...(toConfirm.length ? toConfirm.map((criterion) => `- ${criterion.text}`) : ["- Nothing further; every criterion has verified evidence."]),
    "",
    decisionLine(view, assessment),
    "",
    "Send this message from your own mail account after reviewing it. Orvlet did not send it.",
    "",
  ].join("\n");
}

function icsText(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/\n/gu, "\\n").replace(/([,;])/gu, "\\$1");
}

/** Folds a content line at 75 octets (RFC 5545 §3.1). */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const length = new TextEncoder().encode(char).length;
    if (size + length > (parts.length === 0 ? 75 : 74)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += length;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");

/**
 * A tentative interview proposal as an .ics file (METHOD:PUBLISH, STATUS:TENTATIVE). It is a file the
 * employer may attach to their own invitation; no calendar account is written and nobody is invited.
 */
export function interviewProposalText(
  view: CareerView,
  assessment: CareerAssessment,
  when: { date: string; startTime?: string; durationMinutes?: number },
  memberId: string,
  now: number,
): string {
  const listing = view.listings.find((entry) => entry.id === assessment.listing)!;
  const candidate = view.candidates.find((entry) => entry.id === assessment.candidate)!;
  const member = view.members.find((entry) => entry.id === memberId);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Orvlet//Career workspace//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "BEGIN:VEVENT"];
  lines.push(`UID:${view.id}-${assessment.listing}-${assessment.candidate}-${stamp(now)}@orvlet.local`, `DTSTAMP:${stamp(now)}`, "SEQUENCE:0");
  const day = when.date.replace(/-/gu, "");
  if (when.startTime) {
    const [hours, minutes] = when.startTime.split(":").map(Number);
    const start = new Date(`${when.date}T00:00:00Z`);
    start.setUTCMinutes(hours! * 60 + minutes!);
    const end = new Date(start.getTime() + (when.durationMinutes ?? 60) * 60_000);
    lines.push(`DTSTART:${stamp(start.getTime())}`, `DTEND:${stamp(end.getTime())}`);
  } else {
    const next = new Date(`${when.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    lines.push(`DTSTART;VALUE=DATE:${day}`, `DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replace(/-/gu, "")}`);
  }
  lines.push(
    `SUMMARY:${icsText(`Interview proposal: ${candidate.label} for ${listing.title}`)}`,
    `DESCRIPTION:${icsText([`Proposed by ${member?.name ?? "a member"} from the career workspace "${view.title}".`, decisionLine(view, assessment), CAREER_NO_SEND_SENTENCE, "Attach this to your own invitation; Orvlet did not invite anyone."].join("\n"))}`,
    "STATUS:TENTATIVE",
    "TRANSP:TRANSPARENT",
    "END:VEVENT",
    "END:VCALENDAR",
  );
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

export interface CareerSummary {
  id: string;
  role: CareerRole;
  title: string;
  listings: number;
  candidates: number;
  updatedAt: number;
}
