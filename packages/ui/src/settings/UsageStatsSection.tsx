import { AppUsagePanel } from "@/settings/usage-stats/AppUsagePanel.js";
/** Statistics are read from local model, turn and tool usage records. */
export function UsageStatsSection(props: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  onSetPrice?: () => void;
}) {
  return <AppUsagePanel {...props} />;
}
