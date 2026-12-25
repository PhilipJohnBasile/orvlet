/** main The 4 start times of the process collected epoch in a millisecond). renderer This calculation takes time. */
export interface LaunchMarks {
  /** process.getCreationTime(): The process is created (to the point) T0) */
  createdAt: number;
  /** main/index.ts Top of the module Date.now()(T1) */
  mainStart: number;
  /** app.whenReady Return to entrance Date.now()(T2) */
  appReady: number;
  /** The main window loadWindow within loadURL Previous Date.now()(T3) */
  loadUrl: number;
}

/** The main window loadURL query string carrying inside launch marks The parameters */
export const LAUNCH_MARKS_QUERY_KEY = "orvletLaunchMarks";

export function serializeLaunchMarks(marks: LaunchMarks): string {
  return JSON.stringify(marks);
}

export function parseLaunchMarks(raw: string | null | undefined): LaunchMarks | null {
  if (raw == null || raw === "") {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const keys: (keyof LaunchMarks)[] = ["createdAt", "mainStart", "appReady", "loadUrl"];
  const result = {} as LaunchMarks;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return null;
    }
    result[key] = value;
  }
  return result;
}
