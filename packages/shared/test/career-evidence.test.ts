// Run with: pnpm exec tsx --test packages/shared/test/career-evidence.test.ts
// Career workspaces (specs/career-evidence.md, row 1533): the protected-trait check, listing
// staleness, evidence verification against source text, the criterion assessment without any score,
// the drafts that are never sent, and the honest connector availability report.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CAREER_NO_SEND_SENTENCE,
  applicationDraftText,
  assessCandidate,
  careerConnectorAvailability,
  careerListingInputSchema,
  careerEvidenceInputSchema,
  careerDecisionReasonSchema,
  careerSuggestionSchema,
  evidenceState,
  interviewPracticeText,
  interviewProposalText,
  listingStaleReason,
  outreachDraftText,
  protectedTraitIn,
  quoteFound,
  type CareerAssessment,
  type CareerEvidence,
  type CareerEvidenceView,
  type CareerListing,
  type CareerView,
} from "../src/career-evidence.ts";

const TODAY = "2026-10-10";

const listing = (overrides: Partial<CareerListing> = {}): CareerListing => ({
  id: "listing-1",
  title: "Backend engineer",
  checkedOn: "2026-10-01",
  criteria: [
    { id: "crit-python", text: "Five years of Python services", kind: "required" },
    { id: "crit-team", text: "Led a team of at least three engineers", kind: "preferred" },
  ],
  corrections: [],
  ...overrides,
});

const entry = (overrides: Partial<CareerEvidence> = {}): CareerEvidence => ({
  id: "ev-1",
  listing: "listing-1",
  criterion: "crit-python",
  candidate: "you",
  source: "src-resume",
  quote: "Built Python services for five years",
  uncertainty: "none",
  sourceSha256: "a".repeat(64),
  origin: "user",
  reviewed: true,
  addedAt: 10,
  ...overrides,
});

const view = (evidence: CareerEvidenceView[], listings: CareerListing[] = [listing()]): CareerView => ({
  id: "career-0123456789abcdef",
  role: "jobseeker",
  title: "My search",
  goals: [{ id: "goal-1", text: "Backend role in a small team" }],
  sources: [{ id: "src-resume", label: "Resume", path: "career/resume.md", kind: "candidate", sha256: "a".repeat(64), size: 100, addedAt: 5, status: "ok" }],
  listings: listings.map((item) => ({ ...item, stale: listingStaleReason(item, TODAY) })),
  candidates: [{ id: "you", label: "You", sources: ["src-resume"] }],
  members: [],
  evidence,
  decisions: [],
  assessments: [],
  createdAt: 1,
  updatedAt: 2,
});

test("protected or demographic traits are named and refused; job-related text passes", () => {
  assert.equal(protectedTraitIn("Must be under 30 years old"), "age");
  assert.equal(protectedTraitIn("Under 30"), "age");
  assert.equal(protectedTraitIn("Over 40 need not apply"), "age");
  assert.equal(protectedTraitIn("Aged 25-30 preferred"), "age");
  assert.equal(protectedTraitIn("21 or older"), "age");
  assert.equal(protectedTraitIn("On-call over 40 hours per week is rare"), null, "a work unit is not an age");
  assert.equal(protectedTraitIn("Over 10 years of platform experience"), null, "an experience range is job-related");
  assert.equal(protectedTraitIn("Date of birth on the form"), "age");
  assert.equal(protectedTraitIn("Female candidates preferred"), "gender or sex");
  assert.equal(protectedTraitIn("Christian organization"), "religion");
  assert.equal(protectedTraitIn("Native speaker only"), "national origin");
  assert.equal(protectedTraitIn("Married with children"), "marital or family status");
  assert.equal(protectedTraitIn("Photo required"), "appearance");
  assert.equal(protectedTraitIn("Five years of Python services"), null);
  assert.equal(protectedTraitIn("Must be authorized to work in Germany"), null, "work authorization is not a protected trait");
  const refused = careerListingInputSchema.safeParse({
    id: "listing-1",
    title: "Backend engineer",
    checkedOn: "2026-10-01",
    criteria: [{ id: "c1", text: "No younger than 25", kind: "required" }],
  });
  assert.equal(refused.success, false);
  assert.match(refused.error!.issues[0].message, /Criteria must be job-related; this one names age\./u);
  const quoteRefused = careerEvidenceInputSchema.safeParse({
    id: "ev-1",
    listing: "listing-1",
    criterion: "c1",
    candidate: "you",
    source: "src-resume",
    quote: "I am a 30 year old developer",
    uncertainty: "none",
  });
  assert.equal(quoteRefused.success, false);
  assert.match(quoteRefused.error!.issues[0].message, /Evidence must be job-related; this one names age\./u);
  const reasonRefused = careerDecisionReasonSchema.safeParse("Rejected because she is a woman");
  assert.equal(reasonRefused.success, false);
  assert.match(reasonRefused.error!.issues[0].message, /Decision reasons must be job-related; this one names gender or sex\./u);
});

test("a listing is stale after its closing date or 30 days without a check, and repair is a new date", () => {
  assert.equal(listingStaleReason(listing(), TODAY), null);
  assert.match(listingStaleReason(listing({ closesOn: "2026-10-09" }), TODAY)!, /closed on 2026-10-09/u);
  assert.equal(listingStaleReason(listing({ closesOn: "2026-10-11" }), TODAY), null);
  assert.match(listingStaleReason(listing({ checkedOn: "2026-09-01" }), TODAY)!, /last checked on 2026-09-01/u);
  assert.equal(listingStaleReason(listing({ checkedOn: "2026-09-10" }), TODAY), null, "30 days exactly is still current");
});

test("quotes are verified from the file content, whitespace-folded and case-insensitive", () => {
  assert.equal(quoteFound("Built   PYTHON\n services for five years.", "built python services for five years"), true);
  assert.equal(quoteFound("Built Java services", "Built Python services"), false);
  assert.equal(quoteFound("anything", ""), false);
  const verified = evidenceState(entry(), { status: "ok", content: "Built Python services for five years" });
  assert.equal(verified, "verified");
  assert.equal(evidenceState(entry(), { status: "changed", content: "Rewritten resume" }), "unverified");
  assert.equal(evidenceState(entry(), { status: "missing" }), "source-missing");
  assert.equal(evidenceState(entry({ withdrawn: { reason: "membership-revoked", at: 3 } }), { status: "ok", content: "x" }), "withdrawn");
  assert.equal(evidenceState(entry({ reviewed: false }), { status: "ok", content: "x" }), "suggested");
});

function assess(evidence: CareerEvidenceView[]): CareerAssessment {
  const result = assessCandidate({ listings: [listing()], decisions: [] }, evidence, "listing-1", "you", TODAY);
  assert.ok(result);
  return result;
}

test("the assessment grades criteria from reviewed evidence only: met, uncertain and missing facts", () => {
  const assessment = assess([
    { ...entry(), state: "verified", quote: "Built Python services for five years" },
    { ...entry({ id: "ev-2", criterion: "crit-team", uncertainty: "partial" }), state: "verified", quote: "Mentored two juniors" },
    { ...entry({ id: "ev-3", criterion: "crit-team", uncertainty: "unclear" }), state: "verified", quote: "Team player" },
    { ...entry({ id: "ev-4", criterion: "crit-team", source: "src-old" }), state: "source-missing", quote: undefined },
    { ...entry({ id: "ev-5", criterion: "crit-python", reviewed: false }), state: "suggested" },
    { ...entry({ id: "ev-6", criterion: "crit-python", withdrawn: { reason: "source-removed", at: 9 }, quote: undefined }), state: "withdrawn" },
  ]);
  const python = assessment.criteria.find((criterion) => criterion.id === "crit-python")!;
  const team = assessment.criteria.find((criterion) => criterion.id === "crit-team")!;
  assert.equal(python.status, "met");
  assert.equal(team.status, "uncertain");
  assert.deepEqual(team.reasons, ["The evidence supports this only in part.", "The evidence is unclear."]);
  assert.deepEqual(assessment.counts, { required: { met: 1, uncertain: 0, missing: 0 }, preferred: { met: 0, uncertain: 1, missing: 0 } });
  assert.deepEqual(assessment.withheld.map((item) => item.reason).sort(), [
    "Its source file is missing",
    "Its source was removed from the workspace",
    "Suggested by an answer and not reviewed yet",
  ]);
  const missing = assess([{ ...entry({ criterion: "crit-team" }), state: "verified", quote: "x" }]);
  assert.equal(missing.criteria.find((criterion) => criterion.id === "crit-python")!.status, "missing");
  assert.deepEqual(missing.criteria.find((criterion) => criterion.id === "crit-python")!.evidence, []);
});

test("an unverified quote keeps a criterion uncertain with its reason; there is no score and no ranking", () => {
  const assessment = assess([{ ...entry(), state: "unverified", quote: "Built Python services for five years" }]);
  const python = assessment.criteria.find((criterion) => criterion.id === "crit-python")!;
  assert.equal(python.status, "uncertain");
  assert.deepEqual(python.reasons, ["A quote is no longer found in its source; check the file."]);
  assert.deepEqual(python.evidence, ["ev-1"]);
  assert.equal("score" in assessment, false);
  assert.equal("rank" in assessment, false);
  assert.equal("ranking" in assessment, false);
});

test("the latest human decision is kept next to the assessment and nothing in it rewrites a decision", () => {
  const decisions = [
    { id: "dec-1", listing: "listing-1", candidate: "you", decision: "skip" as const, reason: "Wrong city", at: 11, counts: { required: { met: 0, uncertain: 0, missing: 1 }, preferred: { met: 0, uncertain: 0, missing: 1 } } },
    { id: "dec-2", listing: "listing-1", candidate: "you", decision: "apply" as const, reason: "Better fit after the correction", at: 12, counts: { required: { met: 1, uncertain: 0, missing: 0 }, preferred: { met: 0, uncertain: 0, missing: 1 } } },
  ];
  const result = assessCandidate({ listings: [listing()], decisions }, [], "listing-1", "you", TODAY)!;
  assert.equal(result.decision?.id, "dec-2", "the latest decision is shown");
  assert.equal(result.criteria.find((criterion) => criterion.id === "crit-python")!.status, "missing", "the decision does not grade anything");
});

test("drafts are prepared as review text with the no-send sentence and never a sent state", () => {
  const assessment = assess([{ ...entry(), state: "verified", quote: "Built Python services for five years" }]);
  const text = view([{ ...entry(), state: "verified", quote: "Built Python services for five years" }]);
  for (const draft of [applicationDraftText(text, assessment, 20), interviewPracticeText(text, assessment, 20)]) {
    assert.ok(draft.includes(CAREER_NO_SEND_SENTENCE));
    const withoutNotices = draft.replace(CAREER_NO_SEND_SENTENCE, "").replace("Orvlet did not submit an application.", "").replace("Orvlet did not contact anyone.", "");
    assert.equal(/\b(sent|submitted|scheduled|invited)\b/iu.test(withoutNotices), false);
  }
  const application = applicationDraftText(text, assessment, 20);
  assert.match(application, /# Application draft: Backend engineer/u);
  assert.match(application, /## Your goals/u);
  assert.match(application, /"Built Python services for five years" \(career\/resume\.md\)/u);
  assert.match(application, /Facts to address before applying/u);
  assert.match(application, /Human decision: none recorded yet\./u);
  const practice = interviewPracticeText(text, assessment, 20);
  assert.match(practice, /Interview practice/u);
  assert.match(practice, /1\. Tell us about your experience with: Led a team/u, "the missing criterion is asked first");
  assert.match(practice, /Orvlet did not contact anyone\./u);
});

test("employer drafts name the member and the decision; the interview proposal is a tentative .ics file", () => {
  const employer: CareerView = {
    ...view([]),
    role: "employer",
    title: "Backend hiring",
    candidates: [{ id: "cand-ana", label: "Candidate A", sources: ["src-resume"] }],
    members: [
      { id: "mem-1", name: "Riley Reviewer", role: "reviewer", status: "active", addedAt: 4 },
      { id: "mem-2", name: "Sam Manager", role: "hiring-manager", status: "revoked", addedAt: 4, revokedAt: 25 },
    ],
    decisions: [{ id: "dec-1", listing: "listing-1", candidate: "cand-ana", decision: "advance", by: "mem-2", reason: "Strong services experience", at: 12, counts: { required: { met: 1, uncertain: 0, missing: 0 }, preferred: { met: 0, uncertain: 0, missing: 1 } } }],
  };
  const assessment = assessCandidate({ listings: [listing()], decisions: employer.decisions }, [{ ...entry({ candidate: "cand-ana" }), state: "verified", quote: "Built Python services for five years" }], "listing-1", "cand-ana", TODAY)!;
  const outreach = outreachDraftText(employer, assessment, "mem-1", 30);
  assert.match(outreach, /# Outreach draft to Candidate A: Backend engineer/u);
  assert.match(outreach, /Prepared by Riley Reviewer\./u);
  assert.match(outreach, /Human decision: Advance \(.*by Sam Manager, whose access was later revoked.*\)/u);
  assert.match(outreach, /Orvlet did not send it\./u);
  const proposal = interviewProposalText(employer, assessment, { date: "2026-10-20", startTime: "10:30", durationMinutes: 45 }, "mem-1", 30);
  const unfolded = proposal.replace(/\r\n /gu, "");
  const esc = (value: string) => value.replace(/\\/gu, "\\\\").replace(/\n/gu, "\\n").replace(/([,;])/gu, "\\$1");
  assert.match(proposal, /^BEGIN:VCALENDAR\r\n/u);
  assert.match(proposal, /METHOD:PUBLISH/u);
  assert.match(proposal, /STATUS:TENTATIVE/u);
  assert.match(proposal, /SUMMARY:Interview proposal: Candidate A for Backend engineer/u);
  const description = [
    `Proposed by Riley Reviewer from the career workspace "Backend hiring".`,
    `Human decision: Advance (1970-01-01T00:00:00.012Z, by Sam Manager, whose access was later revoked): Strong services experience`,
    CAREER_NO_SEND_SENTENCE,
    "Attach this to your own invitation; Orvlet did not invite anyone.",
  ].join("\n");
  assert.ok(unfolded.includes(`DESCRIPTION:${esc(description)}`), "the description names the member, the kept decision and the no-send notice");
  assert.ok(proposal.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75), "lines are folded at 75 octets");
});

test("connector availability reports no jobs platform, independent of announced plans", () => {
  const availability = careerConnectorAvailability(["mail", "google", "webdav", "slack"]);
  assert.deepEqual(availability.jobsPlatforms, []);
  assert.deepEqual(availability.deliveryRoutes, ["mail", "google"]);
  assert.match(availability.note, /no jobs-platform connector/u);
  assert.deepEqual(careerConnectorAvailability([]).deliveryRoutes, []);
});

test("a suggested card is validated: evidence must name listed criteria and sources", () => {
  const valid = careerSuggestionSchema.safeParse({
    listing: {
      id: "listing-2",
      title: "Data engineer",
      checkedOn: "2026-10-01",
      criteria: [{ id: "crit-sql", text: "Advanced SQL", kind: "required" }],
    },
    sources: [{ id: "src-jd", label: "Job listing", path: "career/listing.md" }],
    evidence: [{ id: "ev-1", criterion: "crit-sql", source: "src-jd", quote: "Advanced SQL required", uncertainty: "none" }],
    missing: ["No salary range found."],
  });
  assert.equal(valid.success, true);
  const badCriterion = careerSuggestionSchema.safeParse({
    listing: { id: "listing-2", title: "Data engineer", checkedOn: "2026-10-01", criteria: [{ id: "crit-sql", text: "Advanced SQL", kind: "required" }] },
    sources: [{ id: "src-jd", label: "Job listing", path: "career/listing.md" }],
    evidence: [{ id: "ev-1", criterion: "crit-other", source: "src-jd", quote: "q", uncertainty: "none" }],
  });
  assert.equal(badCriterion.success, false);
  assert.match(badCriterion.error!.issues[0].message, /criterion that is not listed/u);
  const badSource = careerSuggestionSchema.safeParse({
    listing: { id: "listing-2", title: "Data engineer", checkedOn: "2026-10-01", criteria: [{ id: "crit-sql", text: "Advanced SQL", kind: "required" }] },
    evidence: [{ id: "ev-1", criterion: "crit-sql", source: "src-jd", quote: "q", uncertainty: "none" }],
  });
  assert.equal(badSource.success, false);
  assert.match(badSource.error!.issues[0].message, /source that is not listed/u);
});
