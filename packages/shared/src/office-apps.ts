/**
 * Office handoff (specs/office-document-bridge.md): which Microsoft Office app opens which document
 * type. Pure; Main checks that the app is installed and opens the file.
 */

export const OFFICE_APP_IDS = ["word", "excel", "powerpoint"] as const;
export type OfficeAppId = (typeof OFFICE_APP_IDS)[number];

export interface OfficeAppDef {
  id: OfficeAppId;
  name: string;
  bundlePath: string;
  extensions: readonly string[];
}

export const OFFICE_APPS: readonly OfficeAppDef[] = [
  {
    id: "word",
    name: "Microsoft Word",
    bundlePath: "/Applications/Microsoft Word.app",
    extensions: ["docx", "docm", "doc", "dotx", "rtf"],
  },
  {
    id: "excel",
    name: "Microsoft Excel",
    bundlePath: "/Applications/Microsoft Excel.app",
    extensions: ["xlsx", "xlsm", "xls", "xltx", "csv"],
  },
  {
    id: "powerpoint",
    name: "Microsoft PowerPoint",
    bundlePath: "/Applications/Microsoft PowerPoint.app",
    extensions: ["pptx", "pptm", "ppt", "potx"],
  },
];

export function isOfficeAppId(value: unknown): value is OfficeAppId {
  return typeof value === "string" && (OFFICE_APP_IDS as readonly string[]).includes(value);
}

/** The Office app for a file path by its extension, or null. Pure. */
export function officeAppForPath(path: string): OfficeAppDef | null {
  const name = path.split(/[\\/]/u).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return OFFICE_APPS.find((app) => app.extensions.includes(extension)) ?? null;
}

export type OfficeHandoffResult = { ok: true } | { ok: false; problem: string };
