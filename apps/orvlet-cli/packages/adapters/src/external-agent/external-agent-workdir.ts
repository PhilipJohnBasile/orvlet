// Shared working-directory and worktree preparation for external agent ports (ACP and native).
import type {
  ExternalAgentBindingData,
  ExternalAgentWorkingDirectory,
  ExternalAgentWorktree,
} from "@orvlet/contracts";
import { ExternalAgentError } from "./errors.js";

export async function prepareExternalAgentWorkingDirectory(input: {
  state: ExternalAgentBindingData;
  workspacePath: string;
  directoryExists(path: string): Promise<boolean>;
  createWorktree?: (signal: AbortSignal) => Promise<ExternalAgentWorktree>;
  signal: AbortSignal;
}): Promise<ExternalAgentWorkingDirectory> {
  const { state, workspacePath, directoryExists, createWorktree, signal } = input;
  const title = state.title;
  if (state.worktree) {
    if (!(await directoryExists(state.worktree.path))) {
      throw new ExternalAgentError("worktree", `The worktree ${state.worktree.path} was removed.`);
    }
    return { cwd: state.worktree.path, worktree: { ...state.worktree }, createdWorktree: false };
  }
  if (!state.useWorktree) {
    state.cwd = workspacePath;
    return { cwd: workspacePath, createdWorktree: false };
  }
  if (!createWorktree) {
    throw new ExternalAgentError(
      "worktree",
      `A separate worktree for ${title} needs the Orvlet app; turn off "Use a separate worktree" to run the agent in the folder itself.`,
    );
  }
  let worktree: ExternalAgentWorktree;
  try {
    worktree = await createWorktree(signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ExternalAgentError(
      "worktree",
      `${message} Turn off "Use a separate worktree" to run the agent in the folder itself.`,
    );
  }
  state.worktree = { ...worktree };
  state.cwd = worktree.path;
  return { cwd: worktree.path, worktree: { ...worktree }, createdWorktree: true };
}
