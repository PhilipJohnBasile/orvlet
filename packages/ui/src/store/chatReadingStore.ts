// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Chat reading settings (specs/chat-reading-settings.md): message order, composer size, reading width and how a
// streaming reply follows. They are per-viewer preferences kept in localStorage; bad stored values normalize
// per field, so one bad value never resets the others.
import { create } from "zustand";
import {
  normalizeChatReadingSettings,
  type ChatReadingSettings,
} from "@/v4/chatReadingSettings.js";
import {
  normalizeStreamingStepSettings,
  type StreamingStepSettings,
} from "@/v4/streamingWindowStep.js";

const STORAGE_KEY = "orvlet.chatReading.v1";

export type StreamingFollowMode = "continuous" | "window-steps";

export interface StoredChatReading {
  reading: ChatReadingSettings;
  streamingFollow: StreamingFollowMode;
  streamingStep: StreamingStepSettings;
}

function read(): StoredChatReading {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "{}") as unknown;
    if (typeof parsed === "object" && parsed !== null) raw = parsed as Record<string, unknown>;
  } catch {
    // Use defaults.
  }
  return {
    reading: normalizeChatReadingSettings(raw.reading),
    streamingFollow: raw.streamingFollow === "window-steps" ? "window-steps" : "continuous",
    streamingStep: normalizeStreamingStepSettings(
      typeof raw.streamingStep === "object" && raw.streamingStep !== null
        ? (raw.streamingStep as Partial<StreamingStepSettings>)
        : {},
    ),
  };
}

interface Store extends StoredChatReading {
  update: (patch: Partial<StoredChatReading>) => void;
}

export const useChatReadingStore = create<Store>((set, get) => ({
  ...read(),
  update: (patch) => {
    const current = get();
    const next: StoredChatReading = {
      reading: normalizeChatReadingSettings({ ...current.reading, ...patch.reading }),
      streamingFollow: patch.streamingFollow ?? current.streamingFollow,
      streamingStep: normalizeStreamingStepSettings({ ...current.streamingStep, ...patch.streamingStep }),
    };
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Keep the in-memory value.
    }
    set(next);
  },
}));
