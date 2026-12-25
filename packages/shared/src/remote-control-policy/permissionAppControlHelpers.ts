// Small builders shared by the app control prompts (specs/app-control-tools.md).
import type { PermissionMessage, PermissionTarget } from "./permissionPresentationTypes.js";

export function message(id: string, values?: Record<string, string | number>): PermissionMessage {
  return values ? { id, values } : { id };
}

export function target(kind: PermissionTarget["kind"], labelId: string, value: string): PermissionTarget {
  return { kind, label: message(labelId), value: value.length > 300 ? `${value.slice(0, 299)}…` : value };
}

export function read(input: Record<string, unknown> | null, key: string): string | undefined {
  const value = input?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function describeTaskUpdate(input: Record<string, unknown> | null): string {
  const changes = [
    read(input, "title") !== undefined ? "rename" : null,
    input?.pinned === true ? "pin" : input?.pinned === false ? "unpin" : null,
    input?.archived === true ? "archive" : input?.archived === false ? "restore" : null,
    // Row 3176: tags replace outright; any tags write is a tag change.
    input?.tags !== undefined ? "tag" : null,
  ].filter((entry): entry is string => entry !== null);
  return changes.length === 1 ? changes[0]! : "change";
}

export function describeLayout(input: Record<string, unknown> | null): PermissionTarget[] {
  const targets: PermissionTarget[] = [];
  if (typeof input?.sidebar_visible === "boolean") {
    targets.push(target("text", "permission.target.change", input.sidebar_visible ? "Show the sidebar" : "Hide the sidebar"));
  }
  const view = read(input, "sidebar_view");
  if (view) targets.push(target("text", "permission.target.change", `Sidebar view: ${view}`));
  if (typeof input?.sidebar_needs_attention === "boolean") {
    targets.push(
      target("text", "permission.target.change", `Needs attention filter: ${input.sidebar_needs_attention ? "on" : "off"}`),
    );
  }
  const split = read(input, "split");
  if (split) targets.push(target("text", "permission.target.change", `Split View: ${split.replace("_", " ")}`));
  if (input?.focus_window === true) targets.push(target("text", "permission.target.change", "Bring the window forward"));
  return targets.slice(0, 3);
}
