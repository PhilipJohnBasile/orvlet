/** Pure rules for the Remote sheet tabs (specs/ui-in-context-settings.md, P5-2). */
export type RemoteSheetTabId = "remote" | "channels";

export interface RemoteSheetTab {
  id: RemoteSheetTabId;
  label: string;
}

const TABS: readonly RemoteSheetTab[] = [
  { id: "remote", label: "Remote control" },
  { id: "channels", label: "Messaging channels" },
];

export const remoteSheetTabs = (): RemoteSheetTab[] => TABS.map((tab) => ({ ...tab }));

/** Unknown values fall back to the first tab. */
export function normalizeRemoteSheetTab(value: unknown): RemoteSheetTabId {
  return TABS.some((tab) => tab.id === value) ? (value as RemoteSheetTabId) : "remote";
}
