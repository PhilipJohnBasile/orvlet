import { useId } from "react";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { ModelConfigHelp } from "@/settings/model-provider-section/ModelConfigHelp.js";
import type { ProviderModelPriceDraft } from "@/settings/model-provider-section/ProviderModelMetadata.js";
import { modelEditorControlStyle } from "@/settings/model-provider-section/modelEditorControlStyle.js";

const PRICE_INPUTS = [
  { field: "inputPerMillion", labelId: "settings.modelProvider.price.input" },
  { field: "outputPerMillion", labelId: "settings.modelProvider.price.output" },
  { field: "cachedInputPerMillion", labelId: "settings.modelProvider.price.cachedInput" },
  { field: "cacheWritePerMillion", labelId: "settings.modelProvider.price.cacheWrite" },
] as const;

/**
 * The user's own price for a model (specs/model-cost-and-budgets.md). Empty inputs mean no price;
 * nothing is prefilled, because Orvlet never ships or guesses prices.
 */
export function ProviderModelPriceFields({
  value,
  overridden,
  onChange,
}: {
  value: ProviderModelPriceDraft;
  overridden: boolean;
  onChange: (value: ProviderModelPriceDraft) => void;
}) {
  const { intl } = useOrvletIntl();
  const baseId = useId();
  return (
    <div data-model-price="true">
      <div className="mb-1 block text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "settings.modelProvider.price" })}
        <ModelConfigHelp field="price" />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {PRICE_INPUTS.map(({ field, labelId }) => {
          const id = `${baseId}-${field}`;
          const label = intl.formatMessage({ id: labelId });
          return (
            <div key={field} className="min-w-0">
              <label htmlFor={id} className="mb-1 block truncate text-ui-sm text-foreground-subtle">
                {label}
              </label>
              <Input
                {...TECHNICAL_INPUT_ATTRIBUTES}
                id={id}
                type="text"
                inputMode="decimal"
                size="lg"
                data-model-price-field={field}
                data-personal-override={overridden && value[field].trim() !== ""}
                className={modelEditorControlStyle(overridden && value[field].trim() !== "")}
                placeholder={intl.formatMessage({ id: "settings.modelProvider.price.none" })}
                value={value[field]}
                aria-label={label}
                onChange={(event) => onChange({ ...value, [field]: event.target.value })}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
