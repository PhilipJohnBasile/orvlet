import { TID_WORKFLOW_ARTIFACT_CHIP, type OrvletSavedWorkflowRun } from "@orvlet/shared";
import type { ArtifactPillSize } from "@/components/workflow-timeline/WorkflowArtifactPill.js";
import { WorkflowArtifactStrip } from "@/components/workflow-timeline/WorkflowArtifactStrip.js";

/**
 * The artifact row in the middle: after the status word of the history row, using the small pill,
 * while in the page header the "Recent Artifacts" use the regular size.
 *
 * ⚠ Terminology: artifact = a product published for users to see by the script's `artifact.*`.
 *
 * The artifact row under the timeline is the same component — the same artifact
 * must look the same everywhere. The two loading sources (legacy
 * `workflows/runs` and v4 notification meta) use four different fields (id /
 * kind / title / version); the row reads only these four.
 */
export function SavedWorkflowArtifactChips({
  artifacts,
  onOpenArtifact,
  className,
  size = "sm",
}: {
  artifacts: NonNullable<OrvletSavedWorkflowRun["artifacts"]>;
  /** The pill is not shown when there is no legacy `parentSessionId`, or when the host does not inject the open capability. */
  onOpenArtifact?: (artifactId: string) => void;
  size?: ArtifactPillSize;
  className?: string;
}) {
  return (
    <WorkflowArtifactStrip
      artifacts={artifacts}
      moreTestId="workflow-run-artifact-chips-more"
      pillTestId={TID_WORKFLOW_ARTIFACT_CHIP}
      size={size}
      testId="workflow-run-artifact-chips"
      {...(className === undefined ? {} : { className })}
      {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
    />
  );
}
