// Career workspaces and human-reviewed candidate evidence (specs/career-evidence.md, row 1533).
// Local Host only: a workspace belongs to a local project, drafts are prepared as review text and
// never sent, and no jobs platform is contacted.
import { ServiceChannels } from "@orvlet/shared";
import type {
  CareerConnectorAvailability,
  CareerDecisionKind,
  CareerEvidenceInput,
  CareerListingInput,
  CareerMemberInput,
  CareerRole,
  CareerSourceInput,
  CareerSuggestion,
  CareerSummary,
  CareerView,
} from "@orvlet/shared/career-evidence";
import { createServiceDescriptor } from "../descriptors.js";

/** A career workspace belongs to a local project. `today` is the client's local date (YYYY-MM-DD). */
export interface CareerProjectRef {
  workspacePath: string;
  workspaceIdentity?: string;
  today?: string;
}

export type CareerWorkspaceRef = CareerProjectRef & { workspaceId: string };

export type CareerDraftKind = "application" | "interview-practice" | "outreach" | "interview-proposal";

/** What an answer's suggestion added to the workspace, and what was refused and why. */
export interface CareerSuggestionOutcome {
  workspace: CareerView;
  listingId: string;
  addedCriteria: string[];
  /** "Criterion text: names age." style refusals, shown to the reviewer. */
  refusedCriteria: string[];
  addedSources: string[];
  refusedSources: string[];
  addedEvidence: string[];
  refusedEvidence: string[];
}

/** Draft text prepared from the workspace as it is now. The user saves it as a file or does not. */
export interface CareerDraft {
  fileName: string;
  text: string;
  /** Always the no-send sentence; there is no sent, submitted or invited state. */
  note: string;
}

export interface ICareerService {
  listWorkspaces(ref: CareerProjectRef): Promise<{ workspaces: CareerSummary[]; damaged: number }>;
  getWorkspace(ref: CareerWorkspaceRef): Promise<CareerView>;
  createWorkspace(ref: CareerProjectRef & { title: string; role: CareerRole }): Promise<CareerView>;
  deleteWorkspace(ref: CareerWorkspaceRef): Promise<{ deleted: true }>;
  saveGoal(ref: CareerWorkspaceRef & { goal: { id: string; text: string } }): Promise<CareerView>;
  removeGoal(ref: CareerWorkspaceRef & { goalId: string }): Promise<CareerView>;
  /** Adds a file inside the project as a source, recording its SHA-256 and size. */
  addSource(ref: CareerWorkspaceRef & { source: CareerSourceInput }): Promise<CareerView>;
  removeSource(ref: CareerWorkspaceRef & { sourceId: string }): Promise<CareerView>;
  /** Adds a listing, or corrects one with each changed field recorded in its history. */
  saveListing(ref: CareerWorkspaceRef & { listing: CareerListingInput }): Promise<CareerView>;
  removeListing(ref: CareerWorkspaceRef & { listingId: string }): Promise<CareerView>;
  saveCandidate(ref: CareerWorkspaceRef & { candidate: { id: string; label: string; sources: string[] } }): Promise<CareerView>;
  removeCandidate(ref: CareerWorkspaceRef & { candidateId: string }): Promise<CareerView>;
  /** Employer workspaces only: reviewers with access to the hiring workspace. */
  addMember(ref: CareerWorkspaceRef & { member: CareerMemberInput }): Promise<CareerView>;
  /** Stops the member and withdraws the entries they added that no active member confirmed. */
  revokeMember(ref: CareerWorkspaceRef & { memberId: string }): Promise<CareerView>;
  saveEvidence(ref: CareerWorkspaceRef & { evidence: CareerEvidenceInput; by?: string }): Promise<CareerView>;
  /** Accept confirms a suggested or withdrawn entry (and re-attributes it); reject removes a suggestion. */
  reviewEvidence(ref: CareerWorkspaceRef & { evidenceId: string; accept: boolean; by?: string }): Promise<CareerView>;
  removeEvidence(ref: CareerWorkspaceRef & { evidenceId: string }): Promise<CareerView>;
  /** A human hiring decision; nothing else in the workspace ever records, changes or removes one. */
  recordDecision(ref: CareerWorkspaceRef & { listingId: string; candidateId: string; decision: CareerDecisionKind; reason: string; by?: string }): Promise<CareerView>;
  /** Adds an answer's suggested listing and evidence; every entry waits for human review. */
  addCareerSuggestion(ref: CareerWorkspaceRef & { suggestion: CareerSuggestion; candidateId: string }): Promise<CareerSuggestionOutcome>;
  /** The draft text as it is now. Nothing is written, sent, submitted or scheduled. */
  prepareDraft(ref: CareerWorkspaceRef & { kind: CareerDraftKind; listingId: string; candidateId: string; by?: string; when?: { date: string; startTime?: string; durationMinutes?: number } }): Promise<CareerDraft>;
  /** What the account connectors actually offer a career workspace; never inferred from plans. */
  connectorAvailability(): Promise<CareerConnectorAvailability>;
}

export const ICareerService = createServiceDescriptor<ICareerService>(ServiceChannels.Career);
