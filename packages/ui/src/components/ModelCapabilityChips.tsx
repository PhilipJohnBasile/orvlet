import { Badge } from "@/components/ui/badge.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  listModelCapabilityChips,
  type ModelCapabilityChip,
  type ModelCapabilityFacts,
} from "@/lib/modelCapabilityChips.js";

function chipLabel(chip: ModelCapabilityChip, format: (id: string, values?: Record<string, string>) => string) {
  switch (chip.kind) {
    case "context":
      return chip.max
        ? format("model.capability.contextOfMax", { context: chip.context, max: chip.max })
        : format("model.capability.context", { context: chip.context });
    case "tools":
      return format("model.capability.tools");
    case "vision":
      return format("model.capability.vision");
    case "reasoning":
      return format("model.capability.reasoning");
  }
}

/** Capability chips (context window, Tools, Vision, Reasoning) rendered identically on every model surface. */
export function ModelCapabilityChips({
  facts,
  variant = "badge",
}: {
  facts: ModelCapabilityFacts;
  variant?: "badge" | "inline";
}) {
  const { intl } = useOrvletIntl();
  const format = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const chips = listModelCapabilityChips(facts);
  if (variant === "inline") {
    return (
      <>
        {chips.map((chip, index) => (
          <span
            key={chip.kind}
            data-model-capability={chip.kind}
            className="text-ui-xs tabular-nums text-foreground-subtle"
          >
            {index > 0 ? <span className="mr-1.5 text-foreground-subtlest" aria-hidden="true">·</span> : null}
            {chipLabel(chip, format)}
          </span>
        ))}
      </>
    );
  }
  return (
    <>
      {chips.map((chip) => (
        <Badge key={chip.kind} variant="secondary" data-model-capability={chip.kind}>
          {chipLabel(chip, format)}
        </Badge>
      ))}
    </>
  );
}
