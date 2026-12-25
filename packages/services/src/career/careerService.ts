/* oxlint-disable eslint(max-lines) -- One owner of a career workspace: sources, listings, evidence, members, decisions, suggestions and drafts together so every state transition keeps the same ownership and review rules. */
// Career workspaces and human-reviewed candidate evidence on the Local Host
// (specs/career-evidence.md, row 1533): one private file per workspace under `{dataRoot}/career/`,
// owned by a project. Selected listing and candidate files become sources with recorded hashes;
// evidence is verified from the file; assessments list criteria, evidence, missing facts and
// uncertainty without any score; drafts are prepared as review text and nothing is ever sent.
import { createHash, randomBytes } from "node:crypto";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { ACCOUNT_CONNECTOR_KINDS } from "@orvlet/shared/account-connectors";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  CAREER_MAX_CANDIDATES,
  CAREER_MAX_DECISIONS,
  CAREER_MAX_EVIDENCE,
  CAREER_MAX_GOALS,
  CAREER_MAX_LISTINGS,
  CAREER_MAX_MEMBERS,
  CAREER_MAX_SOURCES,
  CAREER_MAX_WORKSPACES,
  CAREER_NO_SEND_SENTENCE,
  CAREER_SOURCE_MAX_BYTES,
  CAREER_TEXT_MAX_CHARS,
  EMPLOYER_DECISIONS,
  JOBSEEKER_CANDIDATE_ID,
  JOBSEEKER_DECISIONS,
  applicationDraftText,
  assessCandidate,
  careerCandidateInputSchema,
  careerConnectorAvailability,
  careerDateSchema,
  careerDecisionReasonSchema,
  careerEvidenceInputSchema,
  careerFileSchema,
  careerGoalSchema,
  careerIdSchema,
  careerItemIdSchema,
  careerListingInputSchema,
  careerMemberInputSchema,
  careerSourceInputSchema,
  careerSourcePathSchema,
  careerSuggestionSchema,
  evidenceState,
  interviewPracticeText,
  interviewProposalText,
  listingStaleReason,
  outreachDraftText,
  protectedTraitIn,
  type CareerDecisionKind,
  type CareerEvidence,
  type CareerEvidenceView,
  type CareerFile,
  type CareerListing,
  type CareerSource,
  type CareerSourceStatus,
  type CareerSummary,
  type CareerView,
  type CareerWithdrawnReason,
} from "@orvlet/shared/career-evidence";
import type {
  CareerProjectRef,
  CareerSuggestionOutcome,
  CareerWorkspaceRef,
  ICareerService,
} from "./career.js";

export class CareerRequestError extends Error {}

const NOT_FOUND = "There is no such career workspace in this project.";

type CareerMethods = ICareerService;

function scopeOf(ref: CareerProjectRef): { workspacePath: string; workspaceKey: string } {
  if (!ref || typeof ref.workspacePath !== "string" || !ref.workspacePath.trim()) throw new CareerRequestError("A project is required.");
  const identity = typeof ref.workspaceIdentity === "string" ? ref.workspaceIdentity.trim() : "";
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))
    throw new CareerRequestError("Career workspaces are available for local projects only.");
  return { workspacePath: ref.workspacePath, workspaceKey: identity || ref.workspacePath };
}

function issueText(error: { issues: Array<{ path: PropertyKey[]; message: string }> }, what: string): string {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join(".");
  return `The ${what} is not valid${path ? ` at ${path}` : ""}: ${issue?.message ?? "invalid"}`.replace(/\.?$/u, ".");
}

async function readWorkspace(path: string): Promise<CareerFile | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("The career workspace could not be read.", { cause: error });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error("The career workspace file is not valid JSON; the original file was preserved.", { cause: error });
  }
  const parsed = careerFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("The career workspace file format is unsupported; the original file was preserved.");
  return parsed.data;
}

/** Reads a source file inside the project; null when it is missing, outside, not a file or too large. */
async function readSourceFile(workspacePath: string, relativePath: string): Promise<{ sha256: string; size: number; content: string } | null> {
  try {
    const root = await realpath(workspacePath);
    const target = await realpath(join(root, relativePath));
    if (target !== root && !target.startsWith(`${root}/`)) return null;
    const info = await lstat(target);
    if (!info.isFile() || info.size > CAREER_SOURCE_MAX_BYTES) return null;
    const bytes = await readFile(target);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength, content: bytes.toString("utf8") };
  } catch {
    return null;
  }
}

const show = (value: unknown) => (value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value));
const LISTING_FIELDS = ["title", "source", "postedOn", "closesOn", "checkedOn", "criteria"] as const;

export function createCareerService(options: { dataRoot: () => string; now?: () => number }): CareerMethods {
  const now = options.now ?? Date.now;
  const directory = () => join(options.dataRoot(), "career");
  const pathOf = (workspaceId: unknown) => {
    if (!careerIdSchema.safeParse(workspaceId).success) throw new CareerRequestError(NOT_FOUND);
    return join(directory(), `${workspaceId as string}.json`);
  };
  const write = (path: string, file: CareerFile) => atomicWritePrivateTextFile(path, `${JSON.stringify(careerFileSchema.parse(file), null, 2)}\n`);
  const todayOf = (value: unknown) => {
    const parsed = careerDateSchema.safeParse(value);
    return parsed.success ? parsed.data : new Date(now()).toISOString().slice(0, 10);
  };

  async function view(file: CareerFile, day: string): Promise<CareerView> {
    const sources: Array<CareerSource & { status: CareerSourceStatus }> = [];
    const contents = new Map<string, { status: CareerSourceStatus; content?: string }>();
    for (const source of file.sources) {
      const current = await readSourceFile(file.owner.workspacePath, source.path);
      const status: CareerSourceStatus = !current ? "missing" : current.sha256 === source.sha256 ? "ok" : "changed";
      sources.push({ ...source, status });
      contents.set(source.id, { status, ...(current ? { content: current.content } : {}) });
    }
    const evidence: CareerEvidenceView[] = file.evidence.map((entry) => {
      const state = evidenceState(entry, contents.get(entry.source));
      return { ...entry, ...(entry.quote && state !== "source-missing" ? { quote: entry.quote } : { quote: undefined }), state };
    });
    const assessments: CareerView["assessments"] = [];
    for (const listing of file.listings) {
      for (const candidate of file.candidates) {
        const assessment = assessCandidate(file, evidence, listing.id, candidate.id, day);
        if (assessment) assessments.push(assessment);
      }
    }
    return {
      id: file.id,
      role: file.role,
      title: file.title,
      goals: file.goals,
      sources,
      listings: file.listings.map((listing) => ({ ...listing, stale: listingStaleReason(listing, day) })),
      candidates: file.candidates,
      members: file.members,
      evidence,
      decisions: file.decisions,
      assessments,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
    };
  }

  async function owned(ref: CareerWorkspaceRef): Promise<CareerFile> {
    const scope = scopeOf(ref);
    const file = await readWorkspace(pathOf(ref.workspaceId));
    if (!file || file.owner.workspaceKey !== scope.workspaceKey) throw new CareerRequestError(NOT_FOUND);
    return file;
  }

  async function change(ref: CareerWorkspaceRef, edit: (file: CareerFile) => CareerFile): Promise<CareerView> {
    const scope = scopeOf(ref);
    const path = pathOf(ref.workspaceId);
    const day = todayOf(ref.today);
    const next = await withFileLock(path, async () => {
      const current = await readWorkspace(path);
      if (!current || current.owner.workspaceKey !== scope.workspaceKey) throw new CareerRequestError(NOT_FOUND);
      const edited = { ...edit(current), updatedAt: Math.max(now(), current.updatedAt + 1) };
      await write(path, edited);
      return edited;
    });
    return view(next, day);
  }

  function activeMember(file: CareerFile, by: unknown): string {
    if (file.role !== "employer") throw new CareerRequestError("Reviewers belong to an employer workspace.");
    if (!careerItemIdSchema.safeParse(by).success) throw new CareerRequestError("Name the member who recorded this.");
    const member = file.members.find((entry) => entry.id === by);
    if (!member) throw new CareerRequestError("That member is not in this workspace.");
    if (member.status !== "active") throw new CareerRequestError("That member's access was revoked.");
    return member.id;
  }

  function withdraw(evidence: CareerEvidence[], keep: (entry: CareerEvidence) => boolean, reason: CareerWithdrawnReason, at: number): CareerEvidence[] {
    return evidence.map((entry) =>
      keep(entry) && !entry.withdrawn
        ? { ...entry, ...(reason === "source-removed" ? { quote: undefined } : {}), withdrawn: { reason, at } }
        : entry,
    );
  }

  return {
    async listWorkspaces(ref) {
      const scope = scopeOf(ref);
      const names = await readdir(directory()).catch(() => [] as string[]);
      const workspaces: CareerSummary[] = [];
      let damaged = 0;
      for (const name of names.sort()) {
        if (!name.endsWith(".json") || !careerIdSchema.safeParse(name.slice(0, -5)).success) continue;
        const file = await readWorkspace(join(directory(), name)).catch(() => {
          damaged++;
          return null;
        });
        if (!file || file.id !== name.slice(0, -5) || file.owner.workspaceKey !== scope.workspaceKey) continue;
        workspaces.push({ id: file.id, role: file.role, title: file.title, listings: file.listings.length, candidates: file.candidates.length, updatedAt: file.updatedAt });
      }
      return { workspaces: workspaces.sort((left, right) => right.updatedAt - left.updatedAt), damaged };
    },

    async getWorkspace(ref) {
      return view(await owned(ref), todayOf(ref.today));
    },

    async createWorkspace(ref) {
      const scope = scopeOf(ref);
      const title = typeof ref.title === "string" ? ref.title.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
      if (!title || title.length > CAREER_TEXT_MAX_CHARS) throw new CareerRequestError(`A workspace title is 1 to ${CAREER_TEXT_MAX_CHARS} characters.`);
      if (ref.role !== "jobseeker" && ref.role !== "employer") throw new CareerRequestError("Choose a jobseeker or employer workspace.");
      const names = await readdir(directory()).catch(() => [] as string[]);
      let count = 0;
      for (const name of names) {
        if (!name.endsWith(".json") || !careerIdSchema.safeParse(name.slice(0, -5)).success) continue;
        const existing = await readWorkspace(join(directory(), name)).catch(() => null);
        if (existing?.owner.workspaceKey === scope.workspaceKey) count++;
      }
      if (count >= CAREER_MAX_WORKSPACES) throw new CareerRequestError(`A project keeps at most ${CAREER_MAX_WORKSPACES} career workspaces.`);
      const at = now();
      const file: CareerFile = {
        version: 1,
        id: `career-${randomBytes(8).toString("hex")}`,
        owner: scope,
        role: ref.role,
        title,
        goals: [],
        sources: [],
        listings: [],
        // A jobseeker keeps their own material as the single candidate; an employer adds candidates later.
        candidates: ref.role === "jobseeker" ? [{ id: JOBSEEKER_CANDIDATE_ID, label: "You", sources: [] }] : [],
        members: [],
        evidence: [],
        decisions: [],
        createdAt: at,
        updatedAt: at,
      };
      const path = pathOf(file.id);
      await withFileLock(path, async () => {
        if (await readWorkspace(path)) throw new CareerRequestError("A career workspace with this id already exists.");
        await write(path, file);
      });
      return view(file, todayOf(ref.today));
    },

    async deleteWorkspace(ref) {
      const scope = scopeOf(ref);
      const path = pathOf(ref.workspaceId);
      await withFileLock(path, async () => {
        const current = await readWorkspace(path);
        if (!current || current.owner.workspaceKey !== scope.workspaceKey) throw new CareerRequestError(NOT_FOUND);
        await rm(path, { force: true });
      });
      return { deleted: true as const };
    },

    async saveGoal(ref) {
      const goal = careerGoalSchema.safeParse(ref.goal);
      if (!goal.success) throw new CareerRequestError(issueText(goal.error, "goal"));
      return change(ref, (file) => {
        const exists = file.goals.some((entry) => entry.id === goal.data.id);
        if (!exists && file.goals.length >= CAREER_MAX_GOALS) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_GOALS} goals.`);
        return { ...file, goals: exists ? file.goals.map((entry) => (entry.id === goal.data.id ? goal.data : entry)) : [...file.goals, goal.data] };
      });
    },

    async removeGoal(ref) {
      return change(ref, (file) => {
        if (!file.goals.some((goal) => goal.id === ref.goalId)) throw new CareerRequestError("That goal no longer exists.");
        return { ...file, goals: file.goals.filter((goal) => goal.id !== ref.goalId) };
      });
    },

    async addSource(ref) {
      const parsed = careerSourceInputSchema.safeParse(ref.source);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "source"));
      const input = parsed.data;
      if (!careerSourcePathSchema.safeParse(input.path).success) throw new CareerRequestError("A source is a relative path inside the project.");
      const current = await readSourceFile((await owned(ref)).owner.workspacePath, input.path);
      if (!current) throw new CareerRequestError(`The source "${input.label}" is not a readable file inside this project (${input.path}).`);
      return change(ref, (file) => {
        if (file.sources.some((entry) => entry.path === input.path)) throw new CareerRequestError("That file is already a source in this workspace.");
        if (file.sources.length >= CAREER_MAX_SOURCES) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_SOURCES} sources.`);
        const source: CareerSource = { ...input, sha256: current.sha256, size: current.size, addedAt: now() };
        return { ...file, sources: [...file.sources, source] };
      });
    },

    async removeSource(ref) {
      return change(ref, (file) => {
        if (!file.sources.some((source) => source.id === ref.sourceId)) throw new CareerRequestError("That source is no longer in the workspace.");
        const at = now();
        return {
          ...file,
          sources: file.sources.filter((source) => source.id !== ref.sourceId),
          candidates: file.candidates.map((candidate) => ({ ...candidate, sources: candidate.sources.filter((id) => id !== ref.sourceId) })),
          // The entries stay in the file as withdrawn; their quote is dropped with the source.
          evidence: withdraw(file.evidence, (entry) => entry.source === ref.sourceId, "source-removed", at),
        };
      });
    },

    async saveListing(ref) {
      const parsed = careerListingInputSchema.safeParse(ref.listing);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "listing"));
      const input = parsed.data;
      return change(ref, (file) => {
        const current = file.listings.find((entry) => entry.id === input.id);
        if (!current) {
          if (file.listings.length >= CAREER_MAX_LISTINGS) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_LISTINGS} listings.`);
          const listing: CareerListing = { ...input, corrections: [] };
          return { ...file, listings: [...file.listings, listing] };
        }
        const at = now();
        const corrections = LISTING_FIELDS.filter((field) => show(current[field]) !== show(input[field])).map((field) => ({
          at,
          field,
          from: show(current[field]).slice(0, 4_000),
          to: show(input[field]).slice(0, 4_000),
        }));
        if (corrections.length === 0) return file;
        const listing: CareerListing = { ...input, corrections: [...current.corrections, ...corrections].slice(-10) };
        // A removed criterion withdraws the evidence that supported it.
        const kept = new Set(input.criteria.map((criterion) => criterion.id));
        const at2 = now();
        return {
          ...file,
          listings: file.listings.map((entry) => (entry.id === listing.id ? listing : entry)),
          evidence: withdraw(file.evidence, (entry) => entry.listing === listing.id && !kept.has(entry.criterion), "criterion-removed", at2),
        };
      });
    },

    async removeListing(ref) {
      return change(ref, (file) => {
        const listing = file.listings.find((entry) => entry.id === ref.listingId);
        if (!listing) throw new CareerRequestError("That listing no longer exists.");
        // Recorded evidence and human decisions keep the listing; corrections repair it instead.
        if (file.evidence.some((entry) => entry.listing === listing.id) || file.decisions.some((entry) => entry.listing === listing.id))
          throw new CareerRequestError("Recorded evidence or decisions name this listing; keep it for the record.");
        return { ...file, listings: file.listings.filter((entry) => entry.id !== listing.id) };
      });
    },

    async saveCandidate(ref) {
      const parsed = careerCandidateInputSchema.safeParse(ref.candidate);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "candidate"));
      const input = parsed.data;
      return change(ref, (file) => {
        if (file.role === "jobseeker" && input.id !== JOBSEEKER_CANDIDATE_ID)
          throw new CareerRequestError("A jobseeker workspace keeps one candidate: you.");
        for (const source of input.sources) if (!file.sources.some((entry) => entry.id === source)) throw new CareerRequestError("The candidate names a source this workspace does not have.");
        const exists = file.candidates.some((entry) => entry.id === input.id);
        if (!exists) {
          if (file.candidates.length >= CAREER_MAX_CANDIDATES) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_CANDIDATES} candidates.`);
          return { ...file, candidates: [...file.candidates, input] };
        }
        return { ...file, candidates: file.candidates.map((entry) => (entry.id === input.id ? input : entry)) };
      });
    },

    async removeCandidate(ref) {
      return change(ref, (file) => {
        const candidate = file.candidates.find((entry) => entry.id === ref.candidateId);
        if (!candidate) throw new CareerRequestError("That candidate no longer exists.");
        if (file.role === "jobseeker") throw new CareerRequestError("A jobseeker workspace keeps one candidate: you.");
        if (file.evidence.some((entry) => entry.candidate === candidate.id) || file.decisions.some((entry) => entry.candidate === candidate.id))
          throw new CareerRequestError("Recorded evidence or decisions name this candidate; keep them for the record.");
        return { ...file, candidates: file.candidates.filter((entry) => entry.id !== candidate.id) };
      });
    },

    async addMember(ref) {
      const parsed = careerMemberInputSchema.safeParse(ref.member);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "member"));
      return change(ref, (file) => {
        if (file.role !== "employer") throw new CareerRequestError("Reviewers belong to an employer workspace.");
        const input = parsed.data;
        if (file.members.some((entry) => entry.id === input.id)) throw new CareerRequestError("That member is already in this workspace.");
        if (file.members.length >= CAREER_MAX_MEMBERS) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_MEMBERS} members.`);
        return { ...file, members: [...file.members, { ...input, status: "active", addedAt: now() }] };
      });
    },

    async revokeMember(ref) {
      return change(ref, (file) => {
        const member = file.members.find((entry) => entry.id === ref.memberId);
        if (!member) throw new CareerRequestError("That member is not in this workspace.");
        if (member.status === "revoked") throw new CareerRequestError("That member's access is already revoked.");
        const at = now();
        return {
          ...file,
          members: file.members.map((entry) => (entry.id === member.id ? { ...entry, status: "revoked" as const, revokedAt: at } : entry)),
          // Entries they added that no active member confirmed stop counting; the quotes stay for review.
          evidence: withdraw(file.evidence, (entry) => entry.by === member.id, "membership-revoked", at),
        };
      });
    },

    async saveEvidence(ref) {
      const parsed = careerEvidenceInputSchema.safeParse(ref.evidence);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "evidence"));
      const input = parsed.data;
      return change(ref, (file) => {
        const by = file.role === "employer" ? activeMember(file, ref.by) : undefined;
        if (file.role === "jobseeker" && ref.by !== undefined) throw new CareerRequestError("A jobseeker workspace has no members.");
        if (!file.listings.some((entry) => entry.id === input.listing)) throw new CareerRequestError("The evidence names a listing this workspace does not have.");
        const listing = file.listings.find((entry) => entry.id === input.listing)!;
        if (!listing.criteria.some((entry) => entry.id === input.criterion)) throw new CareerRequestError("The evidence names a criterion that listing does not have.");
        if (!file.candidates.some((entry) => entry.id === input.candidate)) throw new CareerRequestError("The evidence names a candidate this workspace does not have.");
        const source = file.sources.find((entry) => entry.id === input.source);
        if (!source) throw new CareerRequestError("The evidence names a source this workspace does not have.");
        const current = file.evidence.find((entry) => entry.id === input.id);
        if (current) throw new CareerRequestError("An evidence entry with this id already exists.");
        if (file.evidence.length >= CAREER_MAX_EVIDENCE) throw new CareerRequestError(`A workspace has at most ${CAREER_MAX_EVIDENCE} evidence entries.`);
        return {
          ...file,
          evidence: [
            ...file.evidence,
            { ...input, sourceSha256: source.sha256, origin: "user", reviewed: true, ...(by ? { by } : {}), addedAt: now() } satisfies CareerEvidence,
          ],
        };
      });
    },

    async reviewEvidence(ref) {
      const accept = ref.accept === true;
      return change(ref, (file) => {
        const entry = file.evidence.find((item) => item.id === ref.evidenceId);
        if (!entry) throw new CareerRequestError("That evidence entry no longer exists.");
        const by = file.role === "employer" ? activeMember(file, ref.by) : undefined;
        if (file.role === "jobseeker" && ref.by !== undefined) throw new CareerRequestError("A jobseeker workspace has no members.");
        const confirmable = !entry.reviewed || (entry.withdrawn?.reason ?? null) === "membership-revoked";
        if (!confirmable) throw new CareerRequestError("That entry is already reviewed.");
        if (!accept) {
          if (entry.reviewed) throw new CareerRequestError("Only a suggested entry can be rejected; remove reviewed evidence instead.");
          return { ...file, evidence: file.evidence.filter((item) => item.id !== entry.id) };
        }
        return {
          ...file,
          // Confirming re-attributes the entry to the member who confirmed it (or the user), and it counts again.
          evidence: file.evidence.map((item) => (item.id === entry.id ? { ...item, reviewed: true, withdrawn: undefined, by } : item)),
        };
      });
    },

    async removeEvidence(ref) {
      return change(ref, (file) => {
        if (!file.evidence.some((entry) => entry.id === ref.evidenceId)) throw new CareerRequestError("That evidence entry no longer exists.");
        return { ...file, evidence: file.evidence.filter((entry) => entry.id !== ref.evidenceId) };
      });
    },

    async recordDecision(ref) {
      const reason = careerDecisionReasonSchema.safeParse(ref.reason ?? "");
      if (!reason.success) throw new CareerRequestError(issueText(reason.error, "decision reason"));
      // The counts the reviewer saw are recorded with the decision; the decision itself never grades.
      const day = todayOf(ref.today);
      const before = await view(await owned(ref), day);
      const counts = before.assessments.find((entry) => entry.listing === ref.listingId && entry.candidate === ref.candidateId)?.counts ?? {
        required: { met: 0, uncertain: 0, missing: 0 },
        preferred: { met: 0, uncertain: 0, missing: 0 },
      };
      return change(ref, (file) => {
        const by = file.role === "employer" ? activeMember(file, ref.by) : undefined;
        if (file.role === "jobseeker" && ref.by !== undefined) throw new CareerRequestError("A jobseeker workspace has no members.");
        const jobseeker = (JOBSEEKER_DECISIONS as readonly string[]).includes(ref.decision);
        const employer = (EMPLOYER_DECISIONS as readonly string[]).includes(ref.decision);
        if (file.role === "jobseeker" && !jobseeker) throw new CareerRequestError("A jobseeker workspace records Apply or Skip.");
        if (file.role === "employer" && !employer) throw new CareerRequestError("An employer workspace records Advance, Hold or Reject.");
        if (!file.listings.some((entry) => entry.id === ref.listingId)) throw new CareerRequestError("The decision names a listing this workspace does not have.");
        if (!file.candidates.some((entry) => entry.id === ref.candidateId)) throw new CareerRequestError("The decision names a candidate this workspace does not have.");
        if (file.decisions.length >= CAREER_MAX_DECISIONS) throw new CareerRequestError(`A workspace keeps at most ${CAREER_MAX_DECISIONS} decisions.`);
        return {
          ...file,
          decisions: [
            ...file.decisions,
            {
              id: `dec-${randomBytes(6).toString("hex")}`,
              listing: ref.listingId,
              candidate: ref.candidateId,
              decision: ref.decision as CareerDecisionKind,
              ...(by ? { by } : {}),
              reason: reason.data,
              at: now(),
              counts,
            },
          ],
        };
      });
    },

    async addCareerSuggestion(ref) {
      const parsed = careerSuggestionSchema.safeParse(ref.suggestion);
      if (!parsed.success) throw new CareerRequestError(issueText(parsed.error, "suggestion"));
      const suggestion = parsed.data;
      const outcome: Omit<CareerSuggestionOutcome, "workspace"> = {
        listingId: suggestion.listing.id,
        addedCriteria: [],
        refusedCriteria: [],
        addedSources: [],
        refusedSources: [],
        addedEvidence: [],
        refusedEvidence: [],
      };
      // Source files are read before the edit; the locked change only writes the workspace file.
      const scope = scopeOf(ref);
      const reads = new Map<string, { sha256: string; size: number }>();
      for (const source of suggestion.sources ?? []) {
        const read = await readSourceFile(scope.workspacePath, source.path);
        if (read) reads.set(source.id, { sha256: read.sha256, size: read.size });
      }
      const workspace = await change(ref, (file) => {
        if (!file.candidates.some((entry) => entry.id === ref.candidateId)) throw new CareerRequestError("The suggestion names a candidate this workspace does not have.");
        // Criteria never replace the user's: clashing ids get a suffix, and a protected trait is refused.
        const criterionIds = new Map<string, string>();
        const criteria: CareerListing["criteria"] = [];
        for (const criterion of suggestion.listing.criteria) {
          const trait = protectedTraitIn(criterion.text);
          if (trait) {
            outcome.refusedCriteria.push(`${criterion.text}: names ${trait}.`);
            continue;
          }
          let id = criterion.id;
          for (let index = 2; criteria.some((entry) => entry.id === id); index++) id = `${criterion.id}-${index}`;
          criterionIds.set(criterion.id, id);
          criteria.push({ id, text: criterion.text, kind: criterion.kind });
          outcome.addedCriteria.push(criterion.text);
        }
        if (criteria.length === 0) throw new CareerRequestError("Every suggested criterion names a protected trait; nothing was added.");
        let listingId = suggestion.listing.id;
        for (let index = 2; file.listings.some((entry) => entry.id === listingId); index++) listingId = `${suggestion.listing.id}-${index}`;
        outcome.listingId = listingId;
        const listing: CareerListing = {
          id: listingId,
          title: suggestion.listing.title,
          ...(suggestion.listing.closesOn ? { closesOn: suggestion.listing.closesOn } : {}),
          checkedOn: suggestion.listing.checkedOn,
          criteria,
          corrections: [],
        };
        // Suggested sources are added only when they are readable project files.
        const sourceIds = new Map<string, string>();
        const sources = [...file.sources];
        for (const source of suggestion.sources ?? []) {
          const existing = file.sources.find((entry) => entry.path === source.path);
          if (existing) {
            sourceIds.set(source.id, existing.id);
            continue;
          }
          const read = reads.get(source.id);
          if (!read) {
            outcome.refusedSources.push(`${source.path} is not a readable file inside this project.`);
            continue;
          }
          if (sources.length >= CAREER_MAX_SOURCES) {
            outcome.refusedSources.push(`${source.path} would exceed the ${CAREER_MAX_SOURCES} sources a workspace keeps.`);
            continue;
          }
          let id = source.id;
          for (let index = 2; sources.some((entry) => entry.id === id); index++) id = `${source.id}-${index}`;
          sourceIds.set(source.id, id);
          sources.push({ id, label: source.label, path: source.path, kind: "other", sha256: read.sha256, size: read.size, addedAt: now() });
          outcome.addedSources.push(source.path);
        }
        // Every entry arrives as suggested and unreviewed; it never counts until a human accepts it.
        const evidence = [...file.evidence];
        for (const entry of suggestion.evidence) {
          const trait = protectedTraitIn(entry.quote) ?? (entry.note ? protectedTraitIn(entry.note) : null);
          const sourceId = sourceIds.get(entry.source);
          if (trait) {
            outcome.refusedEvidence.push(`${entry.quote.slice(0, 60)}…: names ${trait}.`);
            continue;
          }
          if (!sourceId) {
            outcome.refusedEvidence.push(`Evidence "${entry.quote.slice(0, 60)}…" cites a source that was not added.`);
            continue;
          }
          if (evidence.length >= CAREER_MAX_EVIDENCE) {
            outcome.refusedEvidence.push("The workspace is at its evidence limit.");
            continue;
          }
          let id = entry.id;
          for (let index = 2; evidence.some((item) => item.id === id); index++) id = `${entry.id}-${index}`;
          const source = sources.find((item) => item.id === sourceId)!;
          evidence.push({
            id,
            listing: listingId,
            criterion: criterionIds.get(entry.criterion)!,
            candidate: ref.candidateId,
            source: sourceId,
            quote: entry.quote,
            uncertainty: entry.uncertainty,
            ...(entry.note ? { note: entry.note } : {}),
            sourceSha256: source.sha256,
            origin: "suggested",
            reviewed: false,
            addedAt: now(),
          });
          outcome.addedEvidence.push(id);
        }
        return { ...file, sources, listings: [...file.listings, listing], evidence };
      });
      return { ...outcome, workspace };
    },

    async prepareDraft(ref) {
      const file = await owned(ref);
      const day = todayOf(ref.today);
      // Role refusals come first, so a wrong-role call never reaches a listing or candidate.
      if (ref.kind === "application" || ref.kind === "interview-practice") {
        if (file.role !== "jobseeker")
          throw new CareerRequestError(ref.kind === "application" ? "Application drafts belong to a jobseeker workspace." : "Interview practice belongs to a jobseeker workspace.");
      } else if (ref.kind === "outreach" || ref.kind === "interview-proposal") {
        if (file.role !== "employer")
          throw new CareerRequestError(ref.kind === "outreach" ? "Outreach drafts belong to an employer workspace." : "Interview proposals belong to an employer workspace.");
        activeMember(file, ref.by);
      } else {
        throw new CareerRequestError("Choose one of the drafts this workspace prepares.");
      }
      const current = await view(file, day);
      const assessment = current.assessments.find((entry) => entry.listing === ref.listingId && entry.candidate === ref.candidateId);
      if (!assessment) throw new CareerRequestError("That listing and candidate are not in this workspace.");
      if (assessment.stale) throw new CareerRequestError(`The listing is stale: ${assessment.stale} Correct the listing before preparing a draft.`);
      const when = ref.when;
      switch (ref.kind) {
        case "application": {
          if (ref.candidateId !== JOBSEEKER_CANDIDATE_ID) throw new CareerRequestError("An application draft covers your own material.");
          const listing = current.listings.find((entry) => entry.id === ref.listingId)!;
          return {
            fileName: `application-${listing.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "draft"}.md`,
            text: applicationDraftText(current, assessment, now()),
            note: CAREER_NO_SEND_SENTENCE,
          };
        }
        case "interview-practice": {
          const listing = current.listings.find((entry) => entry.id === ref.listingId)!;
          return {
            fileName: `interview-practice-${listing.title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "draft"}.md`,
            text: interviewPracticeText(current, assessment, now()),
            note: CAREER_NO_SEND_SENTENCE,
          };
        }
        case "outreach": {
          const candidate = current.candidates.find((entry) => entry.id === ref.candidateId)!;
          return {
            fileName: `outreach-${candidate.label.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "candidate"}.md`,
            text: outreachDraftText(current, assessment, ref.by!, now()),
            note: CAREER_NO_SEND_SENTENCE,
          };
        }
        case "interview-proposal": {
          const candidate = current.candidates.find((entry) => entry.id === ref.candidateId)!;
          const date = careerDateSchema.safeParse(when?.date);
          if (!date.success) throw new CareerRequestError("Give the proposed interview date as YYYY-MM-DD.");
          const text = interviewProposalText(current, assessment, { date: date.data, ...(when?.startTime ? { startTime: when.startTime } : {}), ...(when?.durationMinutes ? { durationMinutes: when.durationMinutes } : {}) }, ref.by!, now());
          return {
            fileName: `interview-${candidate.label.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "candidate"}-${date.data}.ics`,
            text,
            note: CAREER_NO_SEND_SENTENCE,
          };
        }
      }
    },

    async connectorAvailability() {
      return careerConnectorAvailability(ACCOUNT_CONNECTOR_KINDS);
    },
  };
}
