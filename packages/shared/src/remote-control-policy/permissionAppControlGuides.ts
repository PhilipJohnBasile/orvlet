// The approval of app_start_review_guides (row 3047, specs/review-guide.md): which pull requests, and what happens.
import type { PermissionPresentation } from "./permissionPresentationTypes.js";
import { message, target } from "./permissionAppControlHelpers.js";

export function describeStartReviewGuides(
  base: { category: "appControl"; risk: PermissionPresentation["risk"] },
  input: Record<string, unknown> | null,
  project: string,
): PermissionPresentation {
  const numbers = Array.isArray(input?.pull_requests) ? input.pull_requests.filter((value): value is number => typeof value === "number") : [];
  return {
    ...base,
    action: message("permission.action.appControl.startReviewGuides"),
    risk: message("permission.risk.appControl.startReviewGuides"),
    title: message("permission.title.appControl.startReviewGuides", { project }),
    targets: [
      target("text", "permission.target.appControl.pullRequests", numbers.map((number) => `#${number}`).join(", ") || "None"),
      target("text", "permission.target.change", "Writes a stored review guide for each pull request using this project's model. Nothing is posted to GitHub and the project folder is not changed."),
    ],
  };
}
