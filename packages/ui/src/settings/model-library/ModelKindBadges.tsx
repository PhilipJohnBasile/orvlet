// The kind badges of a Library row (row 2485): the kind, and "Decisions" on chat models (typed decisions run on any chat model).
import { Badge } from "@/components/ui/badge.js";
import { DECISION_BADGE_TITLE, modelAnswersDecisions, modelKindLabel } from "./modelKind.js";

export function ModelKindBadges({ kind }: { kind: string }) {
  return (
    <>
      <Badge variant="outline" data-testid="model-library-kind">{modelKindLabel(kind)}</Badge>
      {modelAnswersDecisions(kind) ? <Badge variant="outline" data-testid="model-library-decisions" title={DECISION_BADGE_TITLE}>Decisions</Badge> : null}
    </>
  );
}
