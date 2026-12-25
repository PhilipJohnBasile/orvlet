// Office handoff (specs/office-document-bridge.md): open a local document in Microsoft Word, Excel or
// PowerPoint when that app is installed. Main checks the app, the path and the file type, then runs
// `open -a <app> <file>`; the Office app takes over the file like a double-click in Finder. Nothing
// is sent to Office other than the file path, and nothing is read back.
import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  OFFICE_APPS,
  isOfficeAppId,
  officeAppForPath,
  type OfficeAppId,
  type OfficeHandoffResult,
} from "@orvlet/shared/office-apps";

export interface OfficeHandoffDeps {
  exists?: (path: string) => Promise<boolean>;
  isFile?: (path: string) => Promise<boolean>;
  run?: (file: string, args: string[]) => Promise<void>;
}

const defaultExists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const defaultIsFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
const defaultRun = (file: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    execFile(file, args, { timeout: 30_000 }, (error) => (error ? reject(error) : resolve()));
  });

export async function listInstalledOfficeApps(deps: OfficeHandoffDeps = {}): Promise<OfficeAppId[]> {
  const exists = deps.exists ?? defaultExists;
  const installed = await Promise.all(OFFICE_APPS.map((app) => exists(app.bundlePath)));
  return OFFICE_APPS.filter((_app, index) => installed[index]).map((app) => app.id);
}

export async function openInOfficeApp(
  input: { path: unknown; appId: unknown },
  deps: OfficeHandoffDeps = {},
): Promise<OfficeHandoffResult> {
  if (typeof input.path !== "string" || !isAbsolute(input.path) || input.path.includes("\0")) {
    return { ok: false, problem: "The document path is not a local absolute path." };
  }
  if (!isOfficeAppId(input.appId)) return { ok: false, problem: "Unknown Office app." };
  const app = OFFICE_APPS.find((candidate) => candidate.id === input.appId)!;
  if (officeAppForPath(input.path)?.id !== app.id) {
    return { ok: false, problem: `${app.name} does not open this kind of file.` };
  }
  if (!(await (deps.exists ?? defaultExists)(app.bundlePath))) {
    return { ok: false, problem: `${app.name} is not installed in /Applications.` };
  }
  if (!(await (deps.isFile ?? defaultIsFile)(input.path))) {
    return { ok: false, problem: "The document no longer exists on this Mac." };
  }
  try {
    await (deps.run ?? defaultRun)("/usr/bin/open", ["-a", app.bundlePath, input.path]);
    return { ok: true };
  } catch (error) {
    return { ok: false, problem: `${app.name} could not open the document: ${error instanceof Error ? error.message : String(error)}` };
  }
}
