// Linear issues as a task source on the Local Host (specs/linear-issue-tasks.md). The API key lives
// in the Host's encrypted credential store and never leaves the Host; the renderer sees issues,
// drafts and task links only.
import { ServiceChannels } from "@orvlet/shared";
import type {
  LinearIssuePage,
  LinearIssuePreview,
  LinearKeyStatus,
  LinearStatusDraft,
  LinearTaskLink,
  LinearTaskLinkInput,
  LinearTaskOutcome,
  LinearTaskTarget,
} from "@orvlet/shared/linear-issues";
import { createServiceDescriptor } from "../descriptors.js";

export interface ILinearService {
  /** Whether a key is saved. Makes no request. */
  getKeyStatus(account?: string): Promise<LinearKeyStatus>;
  /** Checks the format and saves the key in the encrypted credential store. Makes no request; never returns the key. */
  saveKey(input: { apiKey: string; account?: string }): Promise<LinearKeyStatus>;
  /** The `Viewer` query with the saved key. */
  checkKey(account?: string): Promise<{ name: string }>;
  removeKey(account?: string): Promise<LinearKeyStatus>;
  listIssues(params: { label?: string; teamKey?: string; after?: string }): Promise<LinearIssuePage>;
  previewIssue(params: { identifier: string }): Promise<LinearIssuePreview>;
  /** Reads the issue again, refuses a changed one and returns the task prompt. Creates nothing. */
  prepareTask(params: { identifier: string; digest: string; instruction: string }): Promise<{ issue: LinearIssuePreview; prompt: string }>;
  /** Records the worktree task started from an issue (after the owning Host created the worktree). */
  recordTaskLink(input: LinearTaskLinkInput): Promise<LinearTaskLink>;
  getTaskLink(target: LinearTaskTarget): Promise<LinearTaskLink | null>;
  /** Drafts the status comment for a linked task; nothing is sent. `body` is the user's edited text. */
  draftStatusComment(params: LinearTaskTarget & { outcome: LinearTaskOutcome; summary: string; body?: string }): Promise<LinearStatusDraft>;
  /** Posts a draft this Host issued, only with the confirmation of exactly that draft (API key source). */
  postStatusComment(params: LinearTaskTarget & { draft: LinearStatusDraft; confirmedDigest: string }): Promise<LinearTaskLink>;
  /** Records a comment the renderer posted through the link's MCP server for a draft this Host issued. */
  recordPostedComment(params: LinearTaskTarget & { draftDigest: string; comment: { id: string; url?: string } }): Promise<LinearTaskLink>;
  /** The user chose not to post; the card is hidden. */
  dismissStatusComment(target: LinearTaskTarget): Promise<LinearTaskLink | null>;
}

export const ILinearService = createServiceDescriptor<ILinearService>(ServiceChannels.Linear);
