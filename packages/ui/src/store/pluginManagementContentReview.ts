import type { OrvletPluginContentReview, OrvletPluginDiagnostic } from "@orvlet/shared";
export type PluginContentReviewer = (report: OrvletPluginContentReview) => Promise<boolean>;
export interface PluginContentReviewResult {
  diagnostics: OrvletPluginDiagnostic[];
  contentReview?: OrvletPluginContentReview;
}
interface ReviewTarget { workspacePath: string | null; workspaceIdentity: string | null; operationVersion: number; configScope: unknown }
/** Keep the decision bound to the operation and workspace that requested its preview. */
export async function reviewPluginMutation<T extends PluginContentReviewResult>(input: {
  get: () => ReviewTarget;
  review?: PluginContentReviewer;
  prepare: () => Promise<T>;
}): Promise<string | null | undefined> {
  if (!input.review) return undefined;
  const initial = input.get();
  const isCurrent = () => {
    const current = input.get();
    return current.operationVersion === initial.operationVersion && current.workspacePath === initial.workspacePath && current.configScope === initial.configScope &&
      (current.workspaceIdentity?.trim() || current.workspacePath) === (initial.workspaceIdentity?.trim() || initial.workspacePath);
  };
  const preview = await input.prepare();
  const failure = preview.diagnostics.find((item) => item.severity === "error");
  if (failure) throw new Error(failure.message);
  if (!preview.contentReview) throw new Error("The Host did not provide a content review.");
  if (!isCurrent()) throw new Error("Workspace changed before review.");
  if (!await input.review(preview.contentReview)) return null;
  if (!isCurrent()) throw new Error("Workspace changed. Review the plugin again.");
  if (!preview.contentReview.complete || preview.contentReview.expiresAt <= Date.now()) throw new Error("Content review is incomplete or expired. Review again.");
  return preview.contentReview.reviewId;
}
