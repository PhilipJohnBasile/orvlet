import type { AppUsageRequest, AppUsageSnapshot } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
/** Usage accumulated by this installation. No subscription or vendor monitor endpoints. */
export interface IUsageStatsService {
  getAppUsageSnapshot(request: AppUsageRequest): Promise<AppUsageSnapshot>;
}
export const IUsageStatsService = createServiceDescriptor<IUsageStatsService>(
  ServiceChannels.UsageStats,
);
