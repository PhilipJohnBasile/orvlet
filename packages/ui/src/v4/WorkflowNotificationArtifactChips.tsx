import { TID_CHAT_WORKFLOW_ARTIFACT_CHIP } from "@orvlet/shared";
import type { WorkflowNotificationMeta } from "@orvlet/shared/orvlet-protocol-v4";
import { WorkflowArtifactStrip } from "@/components/workflow-timeline/WorkflowArtifactStrip.js";

/**
 * At the end of the notification header: at most 3 artifact pills + `+N`.
 *
 * ⚠ Terminology: an artifact is a script published to the user as `artifact.*`, which is not the same as the notification
 * `result` (the script's return value); they are not the same thing.
 *
 * Legacy data missing (old messages / previous transcript / previous CLI) ⇒ the entire block is absent; the notification row stays the same as it is today.
 * No backlink (backlink not found in cold storage, session is read-only) ⇒ the pill is disabled instead of disappearing: "what this operation delivered" is a fact,
 * whether it can be opened is a capability. The event stops at the row level — the whole header row is a toggle; the pill is not part of it.
 */
export function WorkflowNotificationArtifactChips({
  artifacts,
  truncated,
  onOpenArtifact,
}: {
  artifacts: NonNullable<Extract<WorkflowNotificationMeta, { kind: "terminal" }>["artifacts"]>;
  /** The shuttle side is truncated (over 8 or filtered — "+N" may be under-reported, so use "…" instead of numbers. */
  truncated?: boolean;
  onOpenArtifact?: (artifactId: string) => void;
}) {
  return (
    <WorkflowArtifactStrip
      artifacts={artifacts}
      moreTestId="workflow-notification-artifacts-more"
      pillTestId={TID_CHAT_WORKFLOW_ARTIFACT_CHIP}
      size="sm"
      variant="link"
      testId="workflow-notification-artifacts"
      {...(truncated === undefined ? {} : { truncated })}
      {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
    />
  );
}
