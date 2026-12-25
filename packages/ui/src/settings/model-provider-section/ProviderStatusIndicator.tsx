import { CircleIcon } from "lucide-react";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const presentation = {
  disabled: { label: "settings.modelProvider.disabledStatus", color: "text-foreground-subtlest" },
  unavailable: { label: "settings.modelProvider.unavailableStatus", color: "text-warning" },
  ready: { label: "settings.modelProvider.readyStatus", color: "text-success" },
} as const;

export function ProviderStatusIndicator({
  provider,
}: {
  provider?: Pick<ProviderSettingsFormProvider, "enabled" | "executable"> | null;
}) {
  const { intl } = useOrvletIntl();
  // Display only; it should not be re-checked by the UI for the key, members of interest, or the model.
  const status =
    provider?.enabled === false ? "disabled" : provider?.executable ? "ready" : "unavailable";
  const { label, color } = presentation[status];
  const text = intl.formatMessage({ id: label });
  return (
    <span
      data-provider-status={status}
      className="inline-flex shrink-0 items-center gap-1 text-ui-xs font-normal text-foreground-subtle"
    >
      <CircleIcon aria-hidden="true" className={`size-2 shrink-0 fill-current ${color}`} />
      <span>{text}</span>
    </span>
  );
}
