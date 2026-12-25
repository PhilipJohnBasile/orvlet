// The pending repository trust question for a user Git action (specs/git-hardening.md, "Prompt").
// One question at a time; concurrent calls for the same repository and digest share it.
import { create } from "zustand";
import type { GitRepositoryTrustDecisionValue, GitRepositoryTrustRequiredData } from "@orvlet/shared";

export interface GitRepositoryTrustQuestion {
  data: GitRepositoryTrustRequiredData;
  /** Saves the decision on the Host that asked (the same Git service). */
  save: (decision: GitRepositoryTrustDecisionValue) => Promise<void>;
}

interface PendingQuestion extends GitRepositoryTrustQuestion {
  waiters: Array<(decision: GitRepositoryTrustDecisionValue | null) => void>;
}

interface GitRepositoryTrustState {
  pending?: PendingQuestion;
  /** Resolves with the saved decision, or null when the user closed the prompt without choosing. */
  ask: (question: GitRepositoryTrustQuestion) => Promise<GitRepositoryTrustDecisionValue | null>;
  settle: (decision: GitRepositoryTrustDecisionValue | null) => void;
}

function sameQuestion(a: GitRepositoryTrustRequiredData, b: GitRepositoryTrustRequiredData): boolean {
  return a.digest === b.digest && a.workspacePath === b.workspacePath && (a.workspaceIdentity ?? "") === (b.workspaceIdentity ?? "");
}

export const useGitRepositoryTrustStore = create<GitRepositoryTrustState>((set, get) => ({
  pending: undefined,
  ask: (question) =>
    new Promise((resolve) => {
      const pending = get().pending;
      if (pending && sameQuestion(pending.data, question.data)) {
        pending.waiters.push(resolve);
        return;
      }
      if (pending) {
        // Another repository is being asked about; this call fails with its original error.
        resolve(null);
        return;
      }
      set({ pending: { ...question, waiters: [resolve] } });
    }),
  settle: (decision) => {
    const pending = get().pending;
    if (!pending) return;
    set({ pending: undefined });
    for (const waiter of pending.waiters) waiter(decision);
  },
}));
