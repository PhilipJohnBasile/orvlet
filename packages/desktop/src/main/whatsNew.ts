// What's new (specs/whats-new.md): the installed version, its build and the release notes bundled
// with the app. Reads one local file; never contacts a network, never checks for updates.
// Electron-free, so the reading and selection rules are testable in Node.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { MAX_RELEASE_NOTES_BYTES, selectReleaseNotes, type WhatsNewInfo } from "@orvlet/shared/whats-new";

export const RELEASE_NOTES_DIRECTORY = "release-notes";
export const RELEASE_NOTES_FILE_NAME = "RELEASE-NOTES.md";

/** Packaged: `Contents/Resources/release-notes/`; development: `packages/desktop/release-notes/`. */
export function resolveReleaseNotesPath(options: {
  isPackaged: boolean;
  resourcesPath: string;
  mainDirectory: string;
}): string {
  return options.isPackaged
    ? join(options.resourcesPath, RELEASE_NOTES_DIRECTORY, RELEASE_NOTES_FILE_NAME)
    : join(options.mainDirectory, "..", "..", RELEASE_NOTES_DIRECTORY, RELEASE_NOTES_FILE_NAME);
}

export interface WhatsNewBuildFacts {
  version: string;
  commit?: string;
  buildTime?: string;
  electronVersion?: string;
  chromiumVersion?: string;
  nodeVersion?: string;
}

function known(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "unknown" && trimmed !== "-" ? trimmed : undefined;
}

export async function readWhatsNew(build: WhatsNewBuildFacts, releaseNotesPath: string): Promise<WhatsNewInfo> {
  const base = {
    version: build.version,
    ...(known(build.commit) ? { commit: known(build.commit) } : {}),
    ...(known(build.buildTime) ? { buildTime: known(build.buildTime) } : {}),
    ...(known(build.electronVersion) ? { electronVersion: known(build.electronVersion) } : {}),
    ...(known(build.chromiumVersion) ? { chromiumVersion: known(build.chromiumVersion) } : {}),
    ...(known(build.nodeVersion) ? { nodeVersion: known(build.nodeVersion) } : {}),
    updates: "none" as const,
  };
  const info = await stat(releaseNotesPath).catch(() => undefined);
  if (!info?.isFile()) {
    return { ...base, notes: null, notesProblem: "This installation has no release notes file." };
  }
  if (info.size > MAX_RELEASE_NOTES_BYTES) {
    return { ...base, notes: null, notesProblem: "The release notes file is too large to show." };
  }
  let text: string;
  try {
    text = await readFile(releaseNotesPath, "utf8");
  } catch {
    return { ...base, notes: null, notesProblem: "The release notes file could not be read." };
  }
  const notes = selectReleaseNotes(text, build.version);
  return notes
    ? { ...base, notes }
    : { ...base, notes: null, notesProblem: "The release notes file lists no versions." };
}
