import type { AppUsageRequest, AppUsageSnapshot } from "@orvlet/shared";
import {
  DEFAULT_USAGE_RETENTION_DAYS,
  pruneAppUsageSnapshotByRetention,
  type UsageRetentionDays,
} from "@orvlet/shared/usage-pace";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";
import type { ISettingService } from "../setting/setting.js";
import type { IUsageStatsService } from "./usageStats.js";
interface UsageStatsServiceDependencies {
  orvletAgentService: Pick<IOrvletAgentService, "getAppUsageStats">;
  settingService?: Pick<ISettingService, "get">;
  getRetentionDays?: () => Promise<UsageRetentionDays | undefined> | UsageRetentionDays | undefined;
  now?: () => number;
}
export function createUsageStatsService(
  dependencies: UsageStatsServiceDependencies,
): IUsageStatsService {
  return {
    async getAppUsageSnapshot(request: AppUsageRequest): Promise<AppUsageSnapshot> {
      const [snapshot, explicitRetention, settings] = await Promise.all([
        dependencies.orvletAgentService.getAppUsageStats({
          range: request.range,
          timeZone: request.timeZone,
        }),
        Promise.resolve(dependencies.getRetentionDays?.()),
        Promise.resolve(dependencies.settingService?.get()).catch(() => undefined),
      ]);
      const retention =
        explicitRetention ?? settings?.usageRetentionDays ?? DEFAULT_USAGE_RETENTION_DAYS;
      return pruneAppUsageSnapshotByRetention(snapshot, retention, dependencies.now?.());
    },
  };
}
