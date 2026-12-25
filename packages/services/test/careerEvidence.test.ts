// Run with: pnpm exec tsx --test packages/services/test/careerEvidence.test.ts
// Career workspaces and human-reviewed candidate evidence (specs/career-evidence.md, row 1533):
// role separation, sources with recorded hashes, stale listings and corrections, evidence verified
// from the file, protected traits refused, membership revocation, preserved human decisions,
// suggestions that wait for review, drafts that are prepared but never delivered, and the honest
// connector availability report.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCareerService } from "../src/career/careerService.js";

const TODAY = "2026-10-10";

const RESUME = [
  "# Jordan Vale",
  "",
  "Backend engineer. Built Python services for five years.",
  "Led a team of three engineers on the payments platform.",
  "Authorized to work in Germany.",
].join("\n");

const LISTING = [
  "# Backend engineer, Northwind Logistics",
  "",
  "Requirements: five years of Python services; authorized to work in Germany.",
  "Preferred: experience leading a small team.",
  "Apply by 2026-11-30.",
].join("\n");

async function fixture(): Promise<{ root: string; project: string; other: string }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-career-"));
  const project = join(root, "project");
  await mkdir(join(project, "career"), { recursive: true });
  await writeFile(join(project, "career", "resume.md"), RESUME);
  await writeFile(join(project, "career", "listing.md"), LISTING);
  return { root, project, other: join(root, "other-project") };
}

async function withFixture(run: (setup: { root: string; project: string; service: ReturnType<typeof createCareerService>; ref: { workspacePath: string; today: string; workspaceId: string } }) => Promise<void>): Promise<void> {
  const { root, project } = await fixture();
  try {
    let clock = 1_000;
    const service = createCareerService({ dataRoot: () => root, now: () => (clock += 10) });
    const created = await service.createWorkspace({ workspacePath: project, title: "My job search", role: "jobseeker", today: TODAY });
    await run({ root, project, service, ref: { workspacePath: project, today: TODAY, workspaceId: created.id } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function jobseekerWorkspace(service: ReturnType<typeof createCareerService>, ref: { workspacePath: string; today: string; workspaceId: string }) {
  await service.saveGoal({ ...ref, goal: { id: "goal-1", text: "A backend role in a small team" } });
  await service.addSource({ ...ref, source: { id: "src-resume", label: "My resume", path: "career/resume.md", kind: "candidate" } });
  await service.addSource({ ...ref, source: { id: "src-listing", label: "Northwind listing", path: "career/listing.md", kind: "listing" } });
  await service.saveCandidate({ ...ref, candidate: { id: "you", label: "You", sources: ["src-resume"] } });
  await service.saveListing({
    ...ref,
    listing: {
      id: "listing-1",
      title: "Backend engineer, Northwind Logistics",
      source: "src-listing",
      postedOn: "2026-10-01",
      closesOn: "2026-11-30",
      checkedOn: "2026-10-08",
      criteria: [
        { id: "crit-python", text: "Five years of Python services", kind: "required" },
        { id: "crit-team", text: "Led a team of at least three engineers", kind: "preferred" },
      ],
    },
  });
  await service.saveEvidence({
    ...ref,
    evidence: {
      id: "ev-python",
      listing: "listing-1",
      criterion: "crit-python",
      candidate: "you",
      source: "src-resume",
      quote: "Built Python services for five years",
      uncertainty: "none",
    },
  });
  await service.saveEvidence({
    ...ref,
    evidence: {
      id: "ev-team",
      listing: "listing-1",
      criterion: "crit-team",
      candidate: "you",
      source: "src-resume",
      quote: "Led a team of three engineers",
      uncertainty: "partial",
      note: "Team size matches; scope of leadership is unclear",
    },
  });
}

test("a jobseeker workspace verifies evidence from the file and shows criteria, evidence, missing facts and uncertainty", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    let view = await service.getWorkspace(ref);
    assert.equal(view.role, "jobseeker");
    assert.deepEqual(view.goals.map((goal) => goal.text), ["A backend role in a small team"]);
    assert.deepEqual(view.sources.map((source) => [source.id, source.status]), [
      ["src-resume", "ok"],
      ["src-listing", "ok"],
    ]);
    const assessment = view.assessments[0];
    assert.deepEqual(assessment.criteria.map((criterion) => [criterion.id, criterion.status]), [
      ["crit-python", "met"],
      ["crit-team", "uncertain"],
    ]);
    assert.deepEqual(assessment.counts, { required: { met: 1, uncertain: 0, missing: 0 }, preferred: { met: 0, uncertain: 1, missing: 0 } });
    assert.deepEqual(assessment.criteria[1].reasons, ["The evidence supports this only in part."]);
    assert.deepEqual(assessment.criteria[1].evidence, ["ev-team"]);
    assert.equal(assessment.decision, undefined);
    // A criterion with no evidence is a missing fact.
    await service.saveListing({
      ...ref,
      listing: {
        id: "listing-1",
        title: "Backend engineer, Northwind Logistics",
        source: "src-listing",
        postedOn: "2026-10-01",
        closesOn: "2026-11-30",
        checkedOn: "2026-10-08",
        criteria: [
          { id: "crit-python", text: "Five years of Python services", kind: "required" },
          { id: "crit-team", text: "Led a team of at least three engineers", kind: "preferred" },
          { id: "crit-k8s", text: "Kubernetes operations experience", kind: "required" },
        ],
      },
    });
    view = await service.getWorkspace(ref);
    const withMissing = view.assessments[0];
    assert.equal(withMissing.criteria.find((criterion) => criterion.id === "crit-k8s")!.status, "missing");
    assert.equal(withMissing.counts.required.missing, 1);
    // A demographic line added to the candidate file leaves the assessment unchanged.
    const before = JSON.stringify(view.assessments);
    await writeFile(join(root, "project", "career", "resume.md"), `${RESUME}\n\nAge 34; photo on request.\n`);
    view = await service.getWorkspace(ref);
    assert.equal(JSON.stringify(view.assessments), before, "demographic fields do not drive the assessment");
    assert.equal(view.sources.find((source) => source.id === "src-resume")!.status, "changed");
  });
});

test("a changed source file keeps a kept quote verified and turns a removed quote unverified; a deleted source withholds it", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    const file = join(root, "project", "career", "resume.md");
    await writeFile(file, `${RESUME}\n\nAlso maintained the CI pipelines.\n`);
    let view = await service.getWorkspace(ref);
    assert.deepEqual(view.evidence.map((entry) => [entry.id, entry.state]), [
      ["ev-python", "verified"],
      ["ev-team", "verified"],
    ]);
    await writeFile(file, RESUME.replace("Built Python services for five years.", "Rewrote the platform in Go."));
    view = await service.getWorkspace(ref);
    assert.deepEqual(view.evidence.map((entry) => [entry.id, entry.state]), [
      ["ev-python", "unverified"],
      ["ev-team", "verified"],
    ]);
    assert.equal(view.assessments[0].criteria[0].status, "uncertain", "an unverified quote keeps the criterion uncertain with its reason");
    assert.match(view.assessments[0].criteria[0].reasons.join(" "), /no longer found in its source/u);
    await unlink(file);
    view = await service.getWorkspace(ref);
    assert.deepEqual(view.evidence.map((entry) => [entry.id, entry.state]), [
      ["ev-python", "source-missing"],
      ["ev-team", "source-missing"],
    ]);
    assert.ok(view.evidence.every((entry) => entry.quote === undefined), "the quote is withheld while its source is missing");
    assert.deepEqual(view.assessments[0].criteria.map((criterion) => criterion.status), ["missing", "missing"]);
    await writeFile(file, RESUME);
    view = await service.getWorkspace(ref);
    assert.deepEqual(view.evidence.map((entry) => entry.state), ["verified", "verified"], "restoring the file restores the entries");
  });
});

test("removing a source withdraws its evidence and drops the quote; the entry stays in the file", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    const view = await service.removeSource({ ...ref, sourceId: "src-resume" });
    const withdrawn = view.evidence.filter((entry) => entry.withdrawn);
    assert.equal(withdrawn.length, 2);
    assert.ok(withdrawn.every((entry) => entry.withdrawn!.reason === "source-removed" && entry.quote === undefined));
    assert.equal(view.assessments[0].criteria[0].status, "missing", "withdrawn entries never count");
    const stored = JSON.parse(await readFile(join(root, "career", `${ref.workspaceId}.json`), "utf8"));
    assert.equal(stored.evidence.length, 2, "the entries stay in the file as withdrawn");
    assert.match(stored.evidence[0].withdrawn.reason, /source-removed/u);
  });
});

test("a listing is stale by closing date or unchecked age and no draft is prepared until it is corrected", async () => {
  await withFixture(async ({ service, ref }) => {
    await jobseekerWorkspace(service, ref);
    // A closing date in the past makes the listing stale.
    await service.saveListing({
      ...ref,
      listing: {
        id: "listing-1",
        title: "Backend engineer, Northwind Logistics",
        source: "src-listing",
        postedOn: "2026-10-01",
        closesOn: "2026-10-05",
        checkedOn: "2026-10-08",
        criteria: [{ id: "crit-python", text: "Five years of Python services", kind: "required" }],
      },
    });
    let view = await service.getWorkspace(ref);
    assert.match(view.listings[0].stale!, /closed on 2026-10-05/u);
    await assert.rejects(service.prepareDraft({ ...ref, kind: "application", listingId: "listing-1", candidateId: "you" }), /The listing is stale: .*closed on 2026-10-05.*Correct the listing before preparing a draft\./u);
    // A new closing date repairs it; the correction is kept in the listing's history.
    view = await service.saveListing({
      ...ref,
      listing: {
        id: "listing-1",
        title: "Backend engineer, Northwind Logistics",
        source: "src-listing",
        postedOn: "2026-10-01",
        closesOn: "2026-11-30",
        checkedOn: "2026-10-08",
        criteria: [{ id: "crit-python", text: "Five years of Python services", kind: "required" }],
      },
    });
    assert.equal(view.listings[0].stale, null);
    assert.deepEqual(
      view.listings[0].corrections.map((entry) => [entry.field, entry.from, entry.to]).slice(-1),
      [["closesOn", "2026-10-05", "2026-11-30"]],
    );
    // Unchecked for over 30 days is stale as well.
    await service.saveListing({
      ...ref,
      listing: {
        id: "listing-1",
        title: "Backend engineer, Northwind Logistics",
        source: "src-listing",
        postedOn: "2026-10-01",
        closesOn: "2026-11-30",
        checkedOn: "2026-08-01",
        criteria: [{ id: "crit-python", text: "Five years of Python services", kind: "required" }],
      },
    });
    view = await service.getWorkspace(ref);
    assert.match(view.listings[0].stale!, /last checked on 2026-08-01/u);
  });
});

test("criteria, quotes, notes and decision reasons that name a protected trait are refused with the trait", async () => {
  await withFixture(async ({ service, ref }) => {
    await jobseekerWorkspace(service, ref);
    await assert.rejects(
      service.saveListing({
        ...ref,
        listing: {
          id: "listing-2",
          title: "Another role",
          checkedOn: "2026-10-08",
          criteria: [{ id: "c1", text: "No younger than 25", kind: "required" }],
        },
      }),
      /Criteria must be job-related; this one names age\./u,
    );
    await assert.rejects(
      service.saveEvidence({
        ...ref,
        evidence: {
          id: "ev-photo",
          listing: "listing-1",
          criterion: "crit-python",
          candidate: "you",
          source: "src-resume",
          quote: "Photo attached",
          uncertainty: "none",
        },
      }),
      /Evidence must be job-related; this one names appearance\./u,
    );
    await assert.rejects(
      service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "you", decision: "apply", reason: "Young team culture" }),
      /Decision reasons must be job-related; this one names age\./u,
    );
  });
});

test("decisions are recorded only by humans and preserved across source changes, re-assessment and revocation", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    const view = await service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "you", decision: "apply", reason: "Strong match on the required criterion" });
    const decision = view.assessments[0].decision!;
    assert.equal(decision.decision, "apply");
    assert.deepEqual(decision.counts.required, { met: 1, uncertain: 0, missing: 0 }, "the counts the reviewer saw are recorded");
    // Source changes and re-assessment never rewrite or remove the decision.
    await writeFile(join(root, "project", "career", "resume.md"), "A completely different resume.");
    let after = await service.getWorkspace(ref);
    assert.equal(after.assessments[0].decision?.id, decision.id);
    assert.equal(after.assessments[0].criteria[0].status, "uncertain", "the assessment moved on; the decision did not");
    after = await service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "you", decision: "skip", reason: "The commute is too long" });
    assert.equal(after.assessments[0].decision?.decision, "skip", "the latest decision is shown");
    assert.equal(after.decisions.length, 2, "earlier decisions stay in the history");
    const stored = JSON.parse(await readFile(join(root, "career", `${ref.workspaceId}.json`), "utf8"));
    assert.deepEqual(stored.decisions.map((entry: { decision: string }) => entry.decision), ["apply", "skip"]);
  });
});

test("an employer workspace keeps reviewers and candidates separate and revocation withdraws unconfirmed entries", async () => {
  const { root, project } = await fixture();
  try {
    let clock = 1_000;
    const service = createCareerService({ dataRoot: () => root, now: () => (clock += 10) });
    const created = await service.createWorkspace({ workspacePath: project, title: "Backend hiring", role: "employer", today: TODAY });
    const ref = { workspacePath: project, today: TODAY, workspaceId: created.id };
    await service.addSource({ ...ref, source: { id: "src-resume", label: "Candidate A resume", path: "career/resume.md", kind: "candidate" } });
    await service.saveCandidate({ ...ref, candidate: { id: "cand-a", label: "Candidate A", sources: ["src-resume"] } });
    await service.saveListing({
      ...ref,
      listing: {
        id: "listing-1",
        title: "Backend engineer",
        checkedOn: "2026-10-08",
        closesOn: "2026-11-30",
        criteria: [{ id: "crit-python", text: "Five years of Python services", kind: "required" }],
      },
    });
    await service.addMember({ ...ref, member: { id: "mem-riley", name: "Riley Reviewer", role: "reviewer" } });
    await service.addMember({ ...ref, member: { id: "mem-sam", name: "Sam Manager", role: "hiring-manager" } });
    await service.saveEvidence({
      ...ref,
      by: "mem-riley",
      evidence: {
        id: "ev-a",
        listing: "listing-1",
        criterion: "crit-python",
        candidate: "cand-a",
        source: "src-resume",
        quote: "Built Python services for five years",
        uncertainty: "none",
      },
    });
    await service.saveEvidence({
      ...ref,
      by: "mem-sam",
      evidence: {
        id: "ev-b",
        listing: "listing-1",
        criterion: "crit-python",
        candidate: "cand-a",
        source: "src-resume",
        quote: "Led a team of three engineers",
        uncertainty: "partial",
      },
    });
    const decided = await service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "cand-a", decision: "advance", by: "mem-sam", reason: "The required criterion has verified evidence" });
    assert.equal(decided.assessments[0].decision?.decision, "advance");
    assert.equal(decided.assessments[0].decision?.by, "mem-sam");
    // Riley is revoked: their unconfirmed entry stops counting; Sam's and the decision stay.
    const revoked = await service.revokeMember({ ...ref, memberId: "mem-riley" });
    assert.equal(revoked.members.find((member) => member.id === "mem-riley")!.status, "revoked");
    assert.equal(revoked.evidence.find((entry) => entry.id === "ev-a")!.state, "withdrawn");
    assert.deepEqual(revoked.evidence.find((entry) => entry.id === "ev-a")!.withdrawn?.reason, "membership-revoked");
    assert.equal(revoked.evidence.find((entry) => entry.id === "ev-b")!.state, "verified");
    assert.equal(revoked.assessments[0].criteria[0].status, "uncertain", "only the unconfirmed entry stopped counting");
    assert.equal(revoked.assessments[0].decision?.decision, "advance", "the earlier decision is never rewritten");
    await assert.rejects(
      service.saveEvidence({
        ...ref,
        by: "mem-riley",
        evidence: { id: "ev-c", listing: "listing-1", criterion: "crit-python", candidate: "cand-a", source: "src-resume", quote: "x", uncertainty: "none" },
      }),
      /That member's access was revoked\./u,
    );
    await assert.rejects(
      service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "cand-a", decision: "reject", by: "mem-riley", reason: "Not enough experience" }),
      /That member's access was revoked\./u,
    );
    // Sam confirms the withdrawn entry: it counts again and is re-attributed to Sam.
    const confirmed = await service.reviewEvidence({ ...ref, evidenceId: "ev-a", accept: true, by: "mem-sam" });
    const entry = confirmed.evidence.find((item) => item.id === "ev-a")!;
    assert.equal(entry.state, "verified");
    assert.equal(entry.withdrawn, undefined);
    assert.equal(entry.by, "mem-sam");
    assert.equal(confirmed.assessments[0].criteria[0].status, "met");
    const stored = JSON.parse(await readFile(join(root, "career", `${ref.workspaceId}.json`), "utf8"));
    assert.equal(stored.decisions[0].by, "mem-sam", "the decision keeps the member who made it");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("role boundaries: reviewers and employer drafts are refused in a jobseeker workspace and the reverse", async () => {
  await withFixture(async ({ service, ref, project }) => {
    await jobseekerWorkspace(service, ref);
    await assert.rejects(service.addMember({ ...ref, member: { id: "mem-1", name: "Riley", role: "reviewer" } }), /Reviewers belong to an employer workspace\./u);
    await assert.rejects(service.prepareDraft({ ...ref, kind: "outreach", listingId: "listing-1", candidateId: "you", by: "mem-1" }), /Outreach drafts belong to an employer workspace\./u);
    await assert.rejects(service.prepareDraft({ ...ref, kind: "interview-proposal", listingId: "listing-1", candidateId: "you", by: "mem-1", when: { date: "2026-10-20" } }), /Interview proposals belong to an employer workspace\./u);
    await assert.rejects(service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "you", decision: "advance", reason: "Good fit" }), /A jobseeker workspace records Apply or Skip\./u);
    const employer = await service.createWorkspace({ workspacePath: project, title: "Hiring", role: "employer", today: TODAY });
    const employerRef = { workspacePath: project, today: TODAY, workspaceId: employer.id };
    await assert.rejects(service.prepareDraft({ ...employerRef, kind: "application", listingId: "listing-1", candidateId: "you" }), /Application drafts belong to a jobseeker workspace\./u);
    await assert.rejects(service.saveEvidence({ ...employerRef, evidence: { id: "ev-1", listing: "listing-1", criterion: "crit-python", candidate: "you", source: "src-resume", quote: "x", uncertainty: "none" } }), /Name the member who recorded this\./u);
  });
});

test("a suggested card waits for review; protected criteria and unknown sources are refused and reported", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    await writeFile(join(root, "project", "career", "extra.md"), "Platform listing: Go services in production.\n");
    const outcome = await service.addCareerSuggestion({
      ...ref,
      candidateId: "you",
      suggestion: {
        listing: {
          id: "listing-suggested",
          title: "Platform engineer",
          checkedOn: "2026-10-08",
          criteria: [
            { id: "crit-go", text: "Go services in production", kind: "required" },
            { id: "crit-age", text: "Under 30", kind: "preferred" },
          ],
        },
        sources: [
          { id: "src-jd", label: "Platform listing", path: "career/extra.md" },
          { id: "src-missing", label: "Removed file", path: "career/gone.md" },
        ],
        evidence: [
          { id: "ev-s1", criterion: "crit-go", source: "src-jd", quote: "Go services in production", uncertainty: "none" },
          { id: "ev-s2", criterion: "crit-age", source: "src-missing", quote: "photo on request", uncertainty: "none" },
          { id: "ev-s3", criterion: "crit-go", source: "src-missing", quote: "something", uncertainty: "unclear" },
        ],
        missing: ["No salary range found."],
      },
    });
    assert.deepEqual(outcome.addedCriteria, ["Go services in production"]);
    assert.deepEqual(outcome.refusedCriteria, ["Under 30: names age."]);
    assert.deepEqual(outcome.addedSources, ["career/extra.md"]);
    assert.deepEqual(outcome.refusedSources, ["career/gone.md is not a readable file inside this project."]);
    assert.deepEqual(outcome.addedEvidence, ["ev-s1"]);
    assert.equal(outcome.refusedEvidence.length, 2, "the protected quote and the unknown source are reported");
    const view = outcome.workspace;
    const suggested = view.evidence.find((entry) => entry.id === "ev-s1")!;
    assert.equal(suggested.state, "suggested");
    assert.equal(suggested.reviewed, false);
    const assessment = view.assessments.find((entry) => entry.listing === outcome.listingId)!;
    assert.equal(assessment.criteria.find((criterion) => criterion.id === "crit-go")!.status, "missing", "a suggested entry never counts until accepted");
    // Accepting counts it; rejecting removes the entry entirely.
    await service.reviewEvidence({ ...ref, evidenceId: "ev-s1", accept: true });
    let after = await service.getWorkspace(ref);
    assert.equal(after.evidence.find((entry) => entry.id === "ev-s1")!.state, "verified");
    assert.equal(after.assessments.find((entry) => entry.listing === outcome.listingId)!.criteria[0].status, "met");
    await service.addCareerSuggestion({
      ...ref,
      candidateId: "you",
      suggestion: {
        listing: { id: "listing-3", title: "SRE", checkedOn: "2026-10-08", criteria: [{ id: "crit-on", text: "On-call experience", kind: "required" }] },
        sources: [{ id: "src-jd", label: "Platform listing", path: "career/extra.md" }],
        evidence: [{ id: "ev-r1", criterion: "crit-on", source: "src-jd", quote: "on-call rotations", uncertainty: "none" }],
      },
    });
    after = await service.getWorkspace(ref);
    assert.equal(after.evidence.find((entry) => entry.id === "ev-r1")!.state, "suggested");
    after = await service.reviewEvidence({ ...ref, evidenceId: "ev-r1", accept: false });
    assert.equal(after.evidence.some((entry) => entry.id === "ev-r1"), false, "a rejected suggestion is removed");
  });
});

test("drafts are prepared as text with the no-send sentence and the workspace writes no file", async () => {
  await withFixture(async ({ service, ref, root }) => {
    await jobseekerWorkspace(service, ref);
    const before = JSON.stringify(await service.getWorkspace(ref));
    const application = await service.prepareDraft({ ...ref, kind: "application", listingId: "listing-1", candidateId: "you" });
    assert.equal(application.fileName.endsWith(".md"), true);
    assert.match(application.text, /# Application draft: Backend engineer, Northwind Logistics/u);
    assert.match(application.text, /"Built Python services for five years" \(career\/resume\.md\)/u);
    assert.match(application.text, /Kubernetes operations experience: No evidence yet|Facts to address/u);
    assert.ok(application.text.includes(application.note));
    assert.match(application.note, /nothing was sent, submitted or scheduled/u);
    const practice = await service.prepareDraft({ ...ref, kind: "interview-practice", listingId: "listing-1", candidateId: "you" });
    assert.match(practice.text, /# Interview practice/u);
    assert.equal(JSON.stringify(await service.getWorkspace(ref)), before, "preparing a draft changes nothing");
    const stored = await readFile(join(root, "career", `${ref.workspaceId}.json`), "utf8");
    assert.equal(/sent|submitted|scheduled|invited/iu.test(stored), false, "no sent state is ever recorded");
  });
});

test("an employer outreach draft and interview proposal name the member and stay files to save", async () => {
  const { root, project } = await fixture();
  try {
    const service = createCareerService({ dataRoot: () => root });
    const created = await service.createWorkspace({ workspacePath: project, title: "Backend hiring", role: "employer", today: TODAY });
    const ref = { workspacePath: project, today: TODAY, workspaceId: created.id };
    await service.addSource({ ...ref, source: { id: "src-resume", label: "Candidate A resume", path: "career/resume.md", kind: "candidate" } });
    await service.saveCandidate({ ...ref, candidate: { id: "cand-a", label: "Candidate A", sources: ["src-resume"] } });
    await service.saveListing({
      ...ref,
      listing: { id: "listing-1", title: "Backend engineer", checkedOn: "2026-10-08", closesOn: "2026-11-30", criteria: [{ id: "crit-python", text: "Five years of Python services", kind: "required" }] },
    });
    await service.addMember({ ...ref, member: { id: "mem-riley", name: "Riley Reviewer", role: "reviewer" } });
    await service.saveEvidence({
      ...ref,
      by: "mem-riley",
      evidence: { id: "ev-a", listing: "listing-1", criterion: "crit-python", candidate: "cand-a", source: "src-resume", quote: "Built Python services for five years", uncertainty: "none" },
    });
    await service.recordDecision({ ...ref, listingId: "listing-1", candidateId: "cand-a", decision: "advance", by: "mem-riley", reason: "Verified required criterion" });
    const outreach = await service.prepareDraft({ ...ref, kind: "outreach", listingId: "listing-1", candidateId: "cand-a", by: "mem-riley" });
    assert.match(outreach.text, /# Outreach draft to Candidate A: Backend engineer/u);
    assert.match(outreach.text, /Prepared by Riley Reviewer\./u);
    assert.match(outreach.text, /Human decision: Advance/u);
    assert.match(outreach.text, /Orvlet did not send it\./u);
    const proposal = await service.prepareDraft({ ...ref, kind: "interview-proposal", listingId: "listing-1", candidateId: "cand-a", by: "mem-riley", when: { date: "2026-10-25", startTime: "14:00", durationMinutes: 45 } });
    const unfolded = proposal.text.replace(/\r\n /gu, "").replace(/\\([;,\\])/gu, "$1");
    assert.equal(proposal.fileName.endsWith(".ics"), true);
    assert.match(proposal.text, /METHOD:PUBLISH/u);
    assert.match(proposal.text, /STATUS:TENTATIVE/u);
    assert.match(unfolded, /nothing was sent, submitted or scheduled/u);
    assert.equal(/ATTENDEE|mailto:/u.test(proposal.text), false, "nobody is invited and no calendar account is named");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sources must be readable project files; a damaged workspace file is preserved and counted", async () => {
  await withFixture(async ({ service, ref, root, project }) => {
    await assert.rejects(
      service.addSource({ ...ref, source: { id: "src-out", label: "Outside", path: "../outside.md", kind: "other" } }),
      /relative path inside the project|not a readable file/u,
    );
    await assert.rejects(
      service.addSource({ ...ref, source: { id: "src-abs", label: "Absolute", path: "/etc/passwd", kind: "other" } }),
      /relative path inside the project|not a readable file/u,
    );
    await assert.rejects(
      service.addSource({ ...ref, source: { id: "src-gone", label: "Gone", path: "career/gone.md", kind: "other" } }),
      /not a readable file inside this project/u,
    );
    await jobseekerWorkspace(service, ref);
    assert.equal((await stat(join(root, "career", `${ref.workspaceId}.json`))).mode & 0o777, 0o600, "the workspace file is private");
    // Another project never sees this workspace.
    assert.deepEqual((await service.listWorkspaces({ workspacePath: join(root, "other") })).workspaces, []);
    await assert.rejects(service.getWorkspace({ workspacePath: join(root, "other"), workspaceId: ref.workspaceId }), /There is no such career workspace in this project\./u);
    await assert.rejects(service.getWorkspace({ workspacePath: project, workspaceIdentity: "remote:session", workspaceId: ref.workspaceId }), /local projects only/u);
    // A damaged file is preserved and counted.
    await writeFile(join(root, "career", `${ref.workspaceId}.json`), "{oops");
    const listed = await service.listWorkspaces({ workspacePath: project, today: TODAY });
    assert.deepEqual(listed, { workspaces: [], damaged: 1 });
    await assert.rejects(service.getWorkspace(ref), /preserved/u);
    assert.equal(await readFile(join(root, "career", `${ref.workspaceId}.json`), "utf8"), "{oops");
  });
});

test("connector availability reports no jobs platform; announced partnerships add none", async () => {
  await withFixture(async ({ service }) => {
    const availability = await service.connectorAvailability();
    assert.deepEqual(availability.jobsPlatforms, []);
    assert.deepEqual(availability.deliveryRoutes, ["mail", "microsoft365", "google"]);
    assert.match(availability.note, /no jobs-platform connector/u);
    assert.match(availability.note, /announced partnerships and planned platforms do not add one/u);
  });
});
