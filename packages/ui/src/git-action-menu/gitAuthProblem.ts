// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GitHub and push authentication problems (specs/git-auth-problem-dialog.md): which failures count, and the store
// that opens the dialog. Pure classification; the dialog is `GitAuthProblemDialog`.
import { create } from "zustand";

export type GitAuthProblemKind = "push-auth" | "gh-missing" | "gh-signed-out" | "gh-unknown";

export interface GitAuthProblem {
  kind: GitAuthProblemKind;
  /** Git's or gh's own output, shown copyable. */
  output: string;
  /** What "Run in terminal" types. */
  command: string | null;
}

const PUSH_AUTH =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|invalid username or password|support for password authentication was removed|repository not found|requested url returned error: 40[13]|remote: permission to .* denied|fatal: unable to access .*(?:403|401)/iu;

/** True when a failed push's output is an authentication problem (not a rejected push or a hook failure). */
export function isPushAuthFailure(output: string): boolean {
  return PUSH_AUTH.test(output);
}

export function pushAuthProblem(output: string): GitAuthProblem | null {
  return isPushAuthFailure(output) ? { kind: "push-auth", output: output.trim(), command: "gh auth setup-git" } : null;
}

export function probeProblem(probe: { state: "signed-in" | "signed-out" | "missing" | "unknown"; output: string; timeoutSeconds: number }): GitAuthProblem | null {
  switch (probe.state) {
    case "signed-in":
      return null;
    case "signed-out":
      return { kind: "gh-signed-out", output: probe.output, command: "gh auth login" };
    case "missing":
      return { kind: "gh-missing", output: probe.output, command: null };
    case "unknown":
      return { kind: "gh-unknown", output: `${probe.output}\nThat does not mean you are signed out: the check just did not answer in time.`, command: "gh auth status" };
  }
}

export const GIT_AUTH_PROBLEM_TITLES: Record<GitAuthProblemKind, string> = {
  "push-auth": "Git could not sign in to push",
  "gh-missing": "GitHub CLI is not installed",
  "gh-signed-out": "GitHub CLI is signed out",
  "gh-unknown": "Could not tell whether GitHub CLI is signed in",
};

interface GitAuthProblemState {
  problem: GitAuthProblem | null;
  report: (problem: GitAuthProblem) => void;
  close: () => void;
}

export const useGitAuthProblemStore = create<GitAuthProblemState>((set) => ({
  problem: null,
  report: (problem) => set({ problem }),
  close: () => set({ problem: null }),
}));

/** Reports a failed push to the dialog when it is an authentication failure; returns whether it did. */
export function reportPushFailure(output: string): boolean {
  const problem = pushAuthProblem(output);
  if (problem) useGitAuthProblemStore.getState().report(problem);
  return problem !== null;
}

/** "Run in terminal": App listens and types the command into a terminal (opening one when none is open). */
export const RUN_IN_TERMINAL_EVENT = "orvlet:run-in-terminal";

export function requestRunInTerminal(command: string): void {
  window.dispatchEvent(new CustomEvent<string>(RUN_IN_TERMINAL_EVENT, { detail: command }));
}
