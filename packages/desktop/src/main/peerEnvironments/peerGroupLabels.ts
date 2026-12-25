// Grouped checkouts (row 3063): the shared label of a project open on two or more machines. The check that this client
// holds orchestration:operate on every member is repeated here in Main, not only in the Settings page.
import type { ProjectGroupView } from "@orvlet/shared/peer-environments";

/** The labels after setting (or, with an empty label, clearing) the label of `project`; refuses a group this client may not edit. */
export function nextGroupLabels(
  current: Readonly<Record<string, string>>,
  groups: readonly ProjectGroupView[],
  project: string,
  label: string,
): Record<string, string> {
  const group = groups.find((candidate) => candidate.project.toLowerCase() === project.trim().toLowerCase());
  if (!group) throw new Error("That project is not open on two or more machines.");
  if (!group.canEdit) throw new Error(group.reason ?? "This client may not change that group.");
  const key = group.project.toLowerCase();
  const { [key]: _removed, ...rest } = current;
  return label ? { ...rest, [key]: label } : rest;
}
