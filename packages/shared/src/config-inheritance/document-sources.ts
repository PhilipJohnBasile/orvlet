import type { DiscoveredInheritedItem } from "./resolve.js";
import type { InheritedContextBundle, InheritedItemStatus } from "./schema.js";

/** Content-free projection of existing decisions; no additional source reads. */
export function documentSourceDecisions(decisions: readonly { item: DiscoveredInheritedItem; status: InheritedItemStatus; statusReason?: string }[]): NonNullable<InheritedContextBundle["documentSources"]> {
  const documents = decisions.filter(({ item }) =>
    (item.kind === "instructions" || item.kind === "rule") && !(item.tool === "orvlet" && item.kind !== "rule"));
  return {
    entries: documents.slice(0, 256).map(({ item, status, statusReason }) => ({
      sourcePath: item.path,
      activation: item.activation ?? { mode: "always" as const },
      status,
      ...(statusReason ? { reason: statusReason.slice(0, 1024) } : {}),
      ...(item.observedRevision ? { observedRevision: item.observedRevision } : {}),
    })),
    omitted: Math.max(0, documents.length - 256),
  };
}
