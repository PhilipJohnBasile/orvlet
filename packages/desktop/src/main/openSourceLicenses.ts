// Open source licences (specs/open-source-licenses.md, row 3130): reads the generated
// THIRD-PARTY-NOTICES.md that ships with the app and serves the list and one entry's notice text.
// One local file; no network. Electron-free so it is testable in Node.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  licenseDetailFor,
  parseThirdPartyNotices,
  type OpenSourceLicenseDetail,
  type OpenSourceLicenseList,
  type ParsedThirdPartyNotices,
} from "@orvlet/shared/open-source-licenses";

export const THIRD_PARTY_NOTICES_FILE_NAME = "THIRD-PARTY-NOTICES.md";
const MAX_NOTICES_BYTES = 16 * 1024 * 1024;

/** Packaged: `Contents/Resources/THIRD-PARTY-NOTICES.md`; development: the repository root. */
export function resolveThirdPartyNoticesPath(options: { isPackaged: boolean; resourcesPath: string; mainDirectory: string }): string {
  return options.isPackaged
    ? join(options.resourcesPath, THIRD_PARTY_NOTICES_FILE_NAME)
    : join(options.mainDirectory, "..", "..", "..", "..", THIRD_PARTY_NOTICES_FILE_NAME);
}

export function createOpenSourceLicenses(path: () => string) {
  let cached: Promise<ParsedThirdPartyNotices | null> | undefined;
  const load = (): Promise<ParsedThirdPartyNotices | null> => {
    cached ??= (async () => {
      const file = path();
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size > MAX_NOTICES_BYTES) return null;
      try {
        return parseThirdPartyNotices(await readFile(file, "utf8"));
      } catch {
        return null;
      }
    })();
    return cached;
  };
  return {
    async list(): Promise<OpenSourceLicenseList> {
      return (await load())?.list ?? { entries: [] };
    },
    async detail(id: string): Promise<OpenSourceLicenseDetail | null> {
      const parsed = await load();
      const entry = parsed?.list.entries.find((candidate) => candidate.id === id);
      return parsed && entry ? licenseDetailFor(parsed, entry) : null;
    },
  };
}
