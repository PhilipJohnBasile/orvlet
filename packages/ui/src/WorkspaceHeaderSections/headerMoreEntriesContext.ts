import { createContext, useContext } from "react";
import type { WorkspaceHeaderMenuEntry } from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";

/**
 * Lets a control placed in the header (the area placement menu, the Council drawer toggle) list itself in the header's
 * labeled More menu when the header is too narrow to show it (council round 2, row 1578 at 820px). Each control registers
 * under its own `source` key, so one control's entries never replace another's. Outside a header the context is null.
 */
export type RegisterHeaderMoreEntries = (source: string, entries: WorkspaceHeaderMenuEntry[]) => void;

export const HeaderMoreEntriesContext = createContext<RegisterHeaderMoreEntries | null>(null);

export function useRegisterHeaderMoreEntries(): RegisterHeaderMoreEntries | null {
  return useContext(HeaderMoreEntriesContext);
}
