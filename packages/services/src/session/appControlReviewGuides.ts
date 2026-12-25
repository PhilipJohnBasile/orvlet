// The agent's review guide tool on the Host (row 3047, specs/review-guide.md): one confirmed call writes guides for up
// to ten pull requests of the project, one after another, and says per pull request what happened.
import type { OrvletAppControlResponse } from "@orvlet/shared";

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export type StartReviewGuides = (
  workspace: { workspacePath: string; workspaceIdentity?: string },
  input: { numbers: number[]; instructions?: string },
) => Promise<Array<{ number: number; status: "written" | "kept" | "failed"; message: string }>>;

export async function handleStartReviewGuides(
  start: StartReviewGuides | undefined,
  workspace: { workspacePath: string; workspaceIdentity?: string },
  operation: { pullRequests: number[]; instructions?: string },
  project: string,
): Promise<OrvletAppControlResponse> {
  if (!start) return { ok: false, code: "refused", message: "Review guides are not available on this Host." };
  try {
    const outcomes = await start(workspace, { numbers: operation.pullRequests, ...(operation.instructions ? { instructions: operation.instructions } : {}) });
    const lines = outcomes.map((outcome) => `#${outcome.number}: ${outcome.status}. ${outcome.message}`);
    return { ok: true, project, message: `Review guides for ${project}:\n${lines.join("\n")}`.slice(0, 1_900) };
  } catch (error) {
    return { ok: false, code: "failed", message: `The review guides could not be written: ${errorMessage(error)}` };
  }
}
