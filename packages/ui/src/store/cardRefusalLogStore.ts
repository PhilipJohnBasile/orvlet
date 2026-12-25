// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The local card-refusal log store (row 1954): renderer-only, kept in this window's
// localStorage on this Mac, never sent anywhere. The pure rules live in
// lib/cardRefusalLog.ts; this file owns storage following chatReadingStore's pattern.
import { create } from "zustand";
import {
  appendCardRefusals,
  cardSourceFingerprint,
  EMPTY_CARD_REFUSAL_LOG,
  normalizeCardRefusalLog,
  type CardRefusalLog,
} from "@/lib/cardRefusalLog.js";

const STORAGE_KEY = "orvlet.cardRefusals.v1";

function read(): CardRefusalLog {
  try {
    return normalizeCardRefusalLog(JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return EMPTY_CARD_REFUSAL_LOG;
  }
}

function write(log: CardRefusalLog): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(log));
  } catch {
    // Storage full or unavailable: the log is best-effort diagnostics.
  }
}

interface CardRefusalLogState {
  log: CardRefusalLog;
  record: (params: {
    scopeKey: string;
    source: string;
    model?: string;
    profile?: string;
    rejections: readonly { cardType: string | null; firstFieldPath: string }[];
  }) => void;
  clear: () => void;
}

export const useCardRefusalLogStore = create<CardRefusalLogState>((set, get) => ({
  log: read(),
  record: ({ scopeKey, source, model, profile, rejections }) => {
    const next = appendCardRefusals(get().log, {
      fingerprint: cardSourceFingerprint(scopeKey, source),
      at: Date.now(),
      model,
      profile,
      rejections,
    });
    if (next === get().log) return;
    write(next);
    set({ log: next });
  },
  clear: () => {
    write(EMPTY_CARD_REFUSAL_LOG);
    set({ log: EMPTY_CARD_REFUSAL_LOG });
  },
}));
