// Grouped checkouts (row 3063, specs/peer-environments.md "Scoped grants"): a project open on two or more machines can carry
// one shared label. Changing it needs the orchestration:operate permission on every machine in the group; a client without it
// sees which machines lack the permission and cannot save. The check is repeated in Main when the action arrives.
import { useCallback, useEffect, useState } from "react";
import type { PeerEnvironmentsAction, PeerEnvironmentsQuery, PeerEnvironmentsQueryResult, PeerEnvironmentsState, ProjectGroupView } from "@orvlet/shared/peer-environments";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function PeerProjectGroups({
  state,
  act,
  query,
  busy,
}: {
  state: PeerEnvironmentsState;
  act: (action: PeerEnvironmentsAction) => void;
  query: (query: PeerEnvironmentsQuery) => Promise<PeerEnvironmentsQueryResult | null>;
  busy: boolean;
}) {
  const [groups, setGroups] = useState<ProjectGroupView[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const labelsKey = JSON.stringify(state.groupLabels);
  const look = useCallback(async () => {
    const result = await query({ type: "projectGroups" });
    if (result?.type === "projectGroups") setGroups(result.groups);
  }, [query]);
  // After the first look, a changed label (from any window) refreshes the list.
  useEffect(() => {
    if (groups !== null) void look();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelsKey]);
  return (
    <>
      <SettingsRow
        label="Grouped checkouts"
        description="A project open on this Mac and on another machine forms a group with one shared label. Changing it needs the operate permission (orchestration:operate) on every machine in the group."
        control={
          <Button variant="outline" disabled={busy} data-testid="peer-groups-refresh" onClick={() => void look()}>
            Show
          </Button>
        }
      />
      {groups?.length === 0 ? <p className="px-4 pb-2 text-ui-sm text-foreground-subtle" data-testid="peer-groups-empty">No project is open on two or more connected machines.</p> : null}
      {groups?.map((group) => {
        const key = group.project.toLowerCase();
        const value = drafts[key] ?? group.label ?? "";
        return (
          <div key={key} className="flex flex-col gap-1 px-4 py-2" data-testid={`peer-group-${key}`} data-can-edit={group.canEdit ? "true" : "false"}>
            <div className="text-ui-base">{group.label ? `${group.label} (${group.project})` : group.project}</div>
            <div className="text-ui-sm text-foreground-subtle" data-testid="peer-group-members">
              {group.members.map((member) => `${member.name}${member.canOperate ? "" : " (cannot operate)"}`).join(" · ")}
            </div>
            <div className="flex items-center gap-2">
              <Input aria-label={`Shared label for ${group.project}`} className="w-56" value={value} disabled={!group.canEdit} data-testid="peer-group-label" onChange={(event) => setDrafts({ ...drafts, [key]: event.target.value })} />
              <Button variant="secondary" disabled={busy || !group.canEdit} data-testid="peer-group-save" onClick={() => act({ type: "setGroupLabel", project: group.project, label: value.trim() })}>
                Save label
              </Button>
            </div>
            {group.canEdit ? null : <p className="text-ui-sm text-foreground-subtle" data-testid="peer-group-reason">{group.reason}</p>}
          </div>
        );
      })}
    </>
  );
}
