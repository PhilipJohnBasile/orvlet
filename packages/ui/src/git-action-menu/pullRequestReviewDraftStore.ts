// Renderer-local private drafts. Spec: specs/github-review-draft-comments.md.
import { gitHubReviewInlineCommentsSchema, type GitHubPullRequestReviewEvent, type GitHubReviewInlineComment } from "@orvlet/shared";
import { nanoid } from "nanoid";
import { createStore } from "zustand/vanilla";

export interface ReviewDraft {
  head: string;
  event: GitHubPullRequestReviewEvent;
  body: string;
  drafts: GitHubReviewInlineComment[];
}

export const emptyReviewDraft: ReviewDraft = { head: "", event: "COMMENT", body: "", drafts: [] };

export function reviewDraftKey(workspacePath: string, workspaceIdentity: string | undefined, number: number, pullRequestUrl?: string) {
  return "orvlet.pr-review.v1." + JSON.stringify([workspaceIdentity?.trim() || workspacePath, pullRequestUrl || workspacePath, number]);
}

export function createReviewDraftStore(storage: () => Storage = () => window.localStorage) {
  const state = createStore<Record<string, ReviewDraft>>(() => ({}));
  const ids = new WeakMap<GitHubReviewInlineComment, string>();
  const lastRead = new Map<string, string | null>();
  function hydrate(key: string) {
    try {
      const raw = storage().getItem(key);
      if (lastRead.has(key) && lastRead.get(key) === raw) return;
      lastRead.set(key, raw);
      if (raw === null) {
        if (state.getState()[key]) state.setState({ [key]: emptyReviewDraft });
        return;
      }
      const value = JSON.parse(raw);
      const comments = gitHubReviewInlineCommentsSchema.safeParse(value?.drafts);
      if (!comments.success || typeof value.head !== "string" || !/^[a-f0-9]{40,64}$/iu.test(value.head) || typeof value.body !== "string" ||
          !["COMMENT", "REQUEST_CHANGES", "APPROVE"].includes(value.event)) return;
      if (!Array.isArray(value.ids) || value.ids.length !== comments.data.length ||
          value.ids.some((id: unknown) => typeof id !== "string") || new Set(value.ids).size !== value.ids.length) return;
      const restored = comments.data.map((comment, index) => {
        ids.set(comment, value.ids[index]);
        return comment;
      });
      state.setState({ [key]: { head: value.head, body: value.body, event: value.event, drafts: restored } });
    } catch { /* Storage can be unavailable or invalid. Keep the in-memory draft. */ }
  }
  function update(key: string, patch: Partial<ReviewDraft>) {
    hydrate(key);
    const next = { ...(state.getState()[key] ?? emptyReviewDraft), ...patch };
    state.setState({ [key]: next });
    try {
      const commentIds = next.drafts.map((comment) => {
        const id = ids.get(comment) ?? nanoid();
        ids.set(comment, id);
        return id;
      });
      const raw = !next.body && !next.drafts.length && next.event === "COMMENT" ? null : JSON.stringify({ ...next, ids: commentIds });
      if (raw === null) storage().removeItem(key);
      else storage().setItem(key, raw);
      lastRead.set(key, raw);
    } catch { /* Keep edits in memory if browser storage is unavailable. */ }
  }
  function clearSummary(key: string, submittedBody: string) {
    hydrate(key);
    if (state.getState()[key]?.body === submittedBody) update(key, { body: "" });
  }
  function submitted(key: string, snapshot: ReviewDraft) {
    hydrate(key);
    const current = state.getState()[key];
    if (!current) return;
    const posted = new Set(snapshot.drafts.map((comment) => ids.get(comment)));
    clearSummary(key, snapshot.body);
    update(key, {
      event: current.event === snapshot.event ? "COMMENT" : current.event,
      drafts: current.drafts.filter((draft) => !snapshot.drafts.includes(draft) && (!ids.has(draft) || !posted.has(ids.get(draft)))),
    });
  }
  return { state, hydrate, update, clearSummary, submitted };
}

export const reviewDraftStore = createReviewDraftStore();
