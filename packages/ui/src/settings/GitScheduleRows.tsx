// Settings → Git rows that act on a schedule: settling idle workspaces and the background remote fetch.
import type { GitWorkflowSettings } from "@orvlet/shared";
import { GitAutoFetchRow } from "@/settings/GitAutoFetchRow.js";
import { SettleIdleDaysRow } from "@/settings/SettleIdleDaysRow.js";

export function GitScheduleRows(props: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  return (
    <>
      <SettleIdleDaysRow {...props} />
      <GitAutoFetchRow {...props} />
    </>
  );
}
