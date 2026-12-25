import type { IProviderSettingsService, ProviderSettingsView } from "@orvlet/services";
import type { ProviderOrderView } from "@/lib/modelProviderOrdering.js";

export async function persistProviderDisplayOrder(params: {
  state: ProviderOrderView;
  providerSettingsService: Pick<IProviderSettingsService, "reorderPersonalProviders">;
}): Promise<ProviderSettingsView> {
  return params.providerSettingsService.reorderPersonalProviders(params.state.providerIds);
}
