// Main's copy of the restricted profile (specs/restricted-profile.md), for the decisions Main makes
// itself: link previews and the app windows' remote images, media and frames. The profile file is
// the only owner; Main reads it at start and again whenever the file's folder changes.
import { watch, type FSWatcher } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { loadEffectiveRestrictedProfile } from "@orvlet/shared/managed-requirements-node";
import {
  INACTIVE_RESTRICTED_PROFILE,
  restrictedProfileEmbedDecision,
  type RestrictedProfileState,
} from "@orvlet/shared/restricted-profile";
import { restrictedProfileHome, restrictedProfilePath } from "@orvlet/shared/restricted-profile-node";

let state: RestrictedProfileState = INACTIVE_RESTRICTED_PROFILE;
let watcher: FSWatcher | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let started: Promise<void> | undefined;

export function currentRestrictedProfile(): RestrictedProfileState {
  return state;
}

export async function refreshRestrictedProfile(): Promise<RestrictedProfileState> {
  try {
    state = await loadEffectiveRestrictedProfile({ env: process.env });
  } catch {
    // Reading failed in an unexpected way: keep the profile on with no exceptions (fail closed).
    state = { ...INACTIVE_RESTRICTED_PROFILE, active: true, error: "The restricted profile could not be read." };
  }
  return state;
}

/** Reads the profile once and follows changes of its file; resolves after the first read. */
export function startRestrictedProfileWatch(logger?: { warn: (...args: unknown[]) => void }): Promise<void> {
  started ??= (async () => {
    const file = restrictedProfilePath(restrictedProfileHome(process.env));
    try {
      // The file is replaced by rename, so its folder is watched; it must exist to be watched.
      await mkdir(dirname(file), { recursive: true });
      watcher = watch(dirname(file), { persistent: false }, (_event, name) => {
        if (name && !name.toString().startsWith(basename(file))) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void refreshRestrictedProfile(), 30);
        timer.unref?.();
      });
      watcher.on("error", () => undefined);
    } catch (error) {
      logger?.warn("[restricted-profile] cannot follow changes of the profile file", error);
    }
    await refreshRestrictedProfile();
  })();
  return started;
}

/** Whether Main may load an embed (remote image, media, frame) or a link preview from `url`. */
export function isRestrictedEmbedAllowed(url: string): boolean {
  return restrictedProfileEmbedDecision(state, url).allowed;
}

/** Same decision from a fresh read of the file (link previews). */
export async function isRestrictedEmbedAllowedFresh(url: string): Promise<boolean> {
  return restrictedProfileEmbedDecision(await refreshRestrictedProfile(), url).allowed;
}

export function stopRestrictedProfileWatch(): void {
  watcher?.close();
  if (timer) clearTimeout(timer);
}
