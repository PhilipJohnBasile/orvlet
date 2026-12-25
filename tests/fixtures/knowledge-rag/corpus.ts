// Fictional "Harbor" operations handbook used by the retrieval tests. No real data.
import type { WorkbenchDocument, WorkbenchQuestion } from "../../../packages/services/src/knowledge/knowledgeWorkbenchTypes.ts";

export const DOCS: WorkbenchDocument[] = [
  {
    path: "handbook/signing.md",
    text: `# Signing keys

Release artifacts are signed with the Harbor signing key held in the vault named lighthouse.

## Rotation

Rotate the signing key every ninety days. Generate the new key pair on the offline laptop, export only the public half, and publish the fingerprint in the changelog.

The old key stays valid for fourteen days so that mirrors can catch up. After that the vault entry is archived and never deleted.

## Emergency revocation

If a key leaks, revoke it at once and announce the revocation on the status page.
`,
  },
  {
    path: "handbook/releases.md",
    text: `# Release process

Every release starts from a tagged commit on the stable branch.

## Publishing notes

Release notes are published on the Harbor docs site under the news section, one page per version. The notes editor on duty drafts them from merged pull request titles.

## Rollback

A bad release is rolled back by re-tagging the previous version and re-running the publish job.
`,
  },
  {
    path: "handbook/oncall.md",
    text: `# On-call

The primary on-call engineer carries the pager for seven days, starting on Monday morning.

## Escalation

If the primary does not acknowledge within ten minutes the page goes to the secondary. After another ten minutes it reaches the engineering manager.

## Handover

Handover happens in the weekly operations meeting. The outgoing engineer writes a short summary of open incidents.
`,
  },
  {
    path: "handbook/backups.md",
    text: `# Backups

Database snapshots are taken nightly at two in the morning and kept for thirty days.

## Restore drill

Once a quarter an engineer restores the latest snapshot into the scratch environment and compares row counts with production. The drill result is logged in the operations journal.

## Offsite copy

A weekly encrypted copy of the snapshots is stored with the secondary storage provider.
`,
  },
  {
    path: "handbook/access.md",
    text: `# Access control

Production access is granted per team and expires after ninety days unless renewed.

## Requesting access

File an access ticket naming the system, the reason and the expiry date. A team lead approves it, and the security group grants it within one business day.

## Offboarding

When someone leaves, the security group removes every grant on their last day.
`,
  },
  {
    path: "handbook/status.md",
    text: `# Status page

Incidents are announced on the status page within fifteen minutes of confirmation.

## Wording

Use plain language: what is affected, since when, and when the next update will come. Do not speculate about causes.

## Closing

An incident is closed on the status page only after the postmortem owner is named.
`,
  },
];

export const QUESTIONS: WorkbenchQuestion[] = [
  { question: "How often is the signing key rotated?", relevant: [{ path: "handbook/signing.md", marker: "ninety days" }] },
  { question: "Where do release notes get published?", relevant: [{ path: "handbook/releases.md", marker: "docs site" }] },
  { question: "Who is paged if the primary engineer does not acknowledge?", relevant: [{ path: "handbook/oncall.md", marker: "secondary" }] },
  { question: "How long are database snapshots kept?", relevant: [{ path: "handbook/backups.md", marker: "thirty days" }] },
  { question: "How do I request production access?", relevant: [{ path: "handbook/access.md", marker: "access ticket" }] },
  { question: "How soon must incidents appear on the status page?", relevant: [{ path: "handbook/status.md", marker: "fifteen minutes" }] },
  { question: "What happens to the old key after rotation?", relevant: [{ path: "handbook/signing.md", marker: "fourteen days" }] },
  { question: "How is a bad release rolled back?", relevant: [{ path: "handbook/releases.md", marker: "re-tagging" }] },
];

/** Compound questions with the gold passages (path + marker) that each part needs. */
export const COMPOUND: { question: string; gold: { path: string; marker: string }[] }[] = [
  {
    question: "How often is the signing key rotated, and where do release notes get published?",
    gold: [{ path: "handbook/signing.md", marker: "ninety days" }, { path: "handbook/releases.md", marker: "docs site" }],
  },
  {
    question: "Who is paged if the primary does not acknowledge? How long are database snapshots kept?",
    gold: [{ path: "handbook/oncall.md", marker: "secondary" }, { path: "handbook/backups.md", marker: "thirty days" }],
  },
  {
    question: "How do I request production access; and how soon must incidents appear on the status page?",
    gold: [{ path: "handbook/access.md", marker: "access ticket" }, { path: "handbook/status.md", marker: "fifteen minutes" }],
  },
  {
    question: "How is a bad release rolled back, and what happens to the old signing key after rotation?",
    gold: [{ path: "handbook/releases.md", marker: "re-tagging" }, { path: "handbook/signing.md", marker: "fourteen days" }],
  },
  {
    question: "When does the restore drill happen and how is the weekly offsite copy stored?",
    gold: [{ path: "handbook/backups.md", marker: "quarter" }, { path: "handbook/backups.md", marker: "encrypted copy" }],
  },
  {
    question: "What does the security group do on offboarding as well as when someone requests access?",
    gold: [{ path: "handbook/access.md", marker: "removes every grant" }, { path: "handbook/access.md", marker: "access ticket" }],
  },
  {
    question: "How do I announce an emergency key revocation and what wording should the status page use?",
    gold: [{ path: "handbook/signing.md", marker: "revoke it" }, { path: "handbook/status.md", marker: "plain language" }],
  },
  {
    question: "Who writes handover summaries and who drafts release notes?",
    gold: [{ path: "handbook/oncall.md", marker: "outgoing engineer" }, { path: "handbook/releases.md", marker: "notes editor" }],
  },
];
