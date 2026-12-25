// Background activity profile choice (specs/background-activity.md): kept in this window profile's local
// storage; the intervals and pauses come from @orvlet/shared/background-activity.
import { create } from "zustand";
import {
  DEFAULT_BACKGROUND_CUSTOM,
  parseBackgroundActivityRequest,
  sanitizeBackgroundCustom,
  sanitizeBackgroundProfile,
  type BackgroundActivityRequest,
  type BackgroundCustomSettings,
  type BackgroundProfile,
} from "@orvlet/shared/background-activity";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";

export const BACKGROUND_ACTIVITY_STORAGE_KEY = "orvlet-background-activity";

interface StoredBackgroundActivity {
  profile: BackgroundProfile;
  custom: BackgroundCustomSettings;
  appliedRequestId?: string;
}

interface BackgroundActivityState extends StoredBackgroundActivity {
  acceptRequest: (request: BackgroundActivityRequest, preserveChoice: boolean) => void;
  setProfile: (profile: BackgroundProfile) => void;
  setCustom: (custom: Partial<BackgroundCustomSettings>) => void;
}

function read(): StoredBackgroundActivity | undefined {
  try {
    const raw = getSafeLocalStorage()?.getItem(BACKGROUND_ACTIVITY_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { profile?: unknown; custom?: unknown; appliedRequestId?: unknown };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return {
      profile: sanitizeBackgroundProfile(parsed.profile),
      custom: sanitizeBackgroundCustom(parsed.custom ?? DEFAULT_BACKGROUND_CUSTOM),
      appliedRequestId: typeof parsed.appliedRequestId === "string" ? parsed.appliedRequestId : undefined,
    };
  } catch {
    return undefined;
  }
}

function persist({ profile, custom, appliedRequestId }: StoredBackgroundActivity): void {
  try {
    getSafeLocalStorage()?.setItem(BACKGROUND_ACTIVITY_STORAGE_KEY, JSON.stringify({ profile, custom, appliedRequestId }));
  } catch {
    // A preference write failure must not block the settings page.
  }
}

export const useBackgroundActivityStore = create<BackgroundActivityState>((set, get) => ({
  ...(read() ?? { profile: "balanced", custom: DEFAULT_BACKGROUND_CUSTOM }),
  acceptRequest: (request, preserveChoice) => {
    const next = parseBackgroundActivityRequest(request);
    if (!next || next.id === get().appliedRequestId) return;
    // Another window may have applied this request and then made a local choice.
    const stored = read() ?? get();
    if (!preserveChoice && stored.appliedRequestId === next.id) {
      set(stored);
      return;
    }
    set({
      profile: preserveChoice ? get().profile : next.profile,
      custom: stored.custom,
      appliedRequestId: next.id,
    });
    persist(get());
  },
  setProfile: (profile) => {
    const stored = read() ?? get();
    set({ profile, custom: stored.custom, appliedRequestId: stored.appliedRequestId });
    persist(get());
  },
  setCustom: (custom) => {
    const stored = read() ?? get();
    const next = sanitizeBackgroundCustom({ ...stored.custom, ...custom });
    set({ profile: stored.profile, custom: next, appliedRequestId: stored.appliedRequestId });
    persist(get());
  },
}));
