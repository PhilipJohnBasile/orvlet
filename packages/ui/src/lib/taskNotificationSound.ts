import classicChimeUrl from "@/assets/notification-sounds/classic-chime.wav";
import taskNotificationPopUrl from "@/assets/notification-sounds/task-notification-pop.mp3";
import type { BundledNotificationSound } from "@orvlet/shared/notification-sounds";
import { isTaskNotificationSoundEnabled } from "@/lib/taskNotificationPreferences.js";

const bundledSoundUrls: Record<BundledNotificationSound, string> = {
  default: taskNotificationPopUrl,
  classic: classicChimeUrl,
};
// One reused element per bundled sound (specs/app-ui-refresh-2026-10.md §12).
const audioBySound = new Map<BundledNotificationSound, HTMLAudioElement>();

function getTaskNotificationAudio(sound: BundledNotificationSound): HTMLAudioElement | null {
  if (typeof Audio === "undefined") {
    return null;
  }

  let audio = audioBySound.get(sound);
  if (!audio) {
    audio = new Audio(bundledSoundUrls[sound]);
    audio.preload = "auto";
    audioBySound.set(sound, audio);
  }

  return audio;
}

async function playBundledSound(sound: BundledNotificationSound): Promise<void> {
  const audio = getTaskNotificationAudio(sound);
  if (!audio) {
    return;
  }

  try {
    // When the same Audio instance is reused for background notifications, if it is not first rewound to the start,
    // the new round of notifications will often be silent because the instance is still at the end of the last playback.
    // Here the playback position is explicitly reset and autoplay restriction errors are caught, so audio failures do not in turn affect the main notification flow.
    audio.pause();
    audio.currentTime = 0;
    await audio.play();
  } catch {
    // Audio effects are an enhancement, so the main notification flow is not interrupted when playback fails.
  }
}

export async function playTaskNotificationSound(sound: BundledNotificationSound = "default"): Promise<void> {
  // On desktop/web, all sound effects are disabled after the "notification has been shown";
  // If the sound switch were no longer checked here, sound would keep playing after it is turned off on the settings page.
  // That would look like the settings are not in effect. Move the final decision to the player entry point so all callers behave consistently.
  if (!isTaskNotificationSoundEnabled()) {
    return;
  }
  await playBundledSound(sound);
}

/** Plays a bundled sound for a Settings preview: it works while notifications are switched off. */
export async function previewBundledNotificationSound(sound: BundledNotificationSound): Promise<void> {
  await playBundledSound(sound);
}
