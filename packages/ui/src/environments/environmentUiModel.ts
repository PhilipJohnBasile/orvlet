// Pure helpers for the project environment UI (specs/project-environments.md). No React, no I/O.
import { isRemoteWorkspaceIdentity, type ProjectEnvironmentDefinition } from "@orvlet/shared";

export function isLocalEnvironmentWorkspace(
  workspacePath: string | null | undefined,
  workspaceIdentity: string | null | undefined,
): workspacePath is string {
  if (!workspacePath) return false;
  const identity = workspaceIdentity?.trim();
  return !identity || !(identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity));
}

/** Why file-declared environment commands cannot run while the folder is untrusted. */
export const FOLDER_UNTRUSTED_REASON = "Trust this folder before running its environment scripts.";

export interface WorkspaceDefaultRow {
  id: string;
  label: string;
  value: string;
}

/**
 * Row 3183: the workspace defaults a repository file declares, as table rows. Only values the file
 * actually sets appear; secrets are listed by name only (their values live in the credential store).
 */
export function workspaceDefaultsRows(definition: ProjectEnvironmentDefinition | undefined): WorkspaceDefaultRow[] {
  if (!definition) return [];
  const rows: WorkspaceDefaultRow[] = [];
  if (definition.settings?.imageAttachmentMaxMb !== undefined) {
    rows.push({ id: "image-attachment-max-mb", label: "Largest image attachment", value: `${definition.settings.imageAttachmentMaxMb} MB` });
  }
  if (definition.autoVerify !== undefined) {
    rows.push({ id: "auto-verify", label: "Browser check after UI changes", value: definition.autoVerify ? "On" : "Off" });
  }
  for (const [name, value] of Object.entries(definition.env).sort(([a], [b]) => a.localeCompare(b))) {
    rows.push({ id: `env-${name}`, label: `Environment variable ${name}`, value });
  }
  for (const name of Object.keys(definition.secrets).sort((a, b) => a.localeCompare(b))) {
    rows.push({ id: `secret-${name}`, label: `Secret ${name}`, value: "From the credential store" });
  }
  return rows;
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a transport prefix; keep the Host's plain-English sentence.
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function environmentShortcutLabel(slot: number): string {
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
  return isMac ? `⌃⌥${slot}` : `Ctrl+Alt+${slot}`;
}

/** Ctrl+Alt+<digit> outside text fields selects the action in that shortcut slot. */
export function resolveEnvironmentShortcutSlot(event: {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  code: string;
}): number | null {
  if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return null;
  const match = /^Digit([1-9])$/.exec(event.code);
  return match ? Number(match[1]) : null;
}


/**
 * Header collapse (specs/project-environments.md, "Interface"). Below this header width the action
 * and review buttons collapse into the panel. The panel trigger is the popover's anchor and gets no
 * collapse class, so an open panel never loses its anchor to the header collapse.
 */
export const ENVIRONMENT_HEADER_COLLAPSE = {
  inlineControls: "@max-[640px]/workspace-header:hidden",
  panelTrigger: "",
} as const;

/**
 * An anchored panel may stay open only while its trigger has a box. A hidden (`display: none`) or
 * detached trigger reports a zero rect, and a popover anchored to it would float at the window's
 * top-left corner, so the panel closes instead.
 */
export function isPanelAnchorVisible(
  anchor: { isConnected: boolean; getBoundingClientRect(): { width: number; height: number } } | null,
): boolean {
  if (!anchor?.isConnected) return false;
  const rect = anchor.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}
