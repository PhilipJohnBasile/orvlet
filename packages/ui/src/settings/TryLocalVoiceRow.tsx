// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Settings → Voice → "Try this voice" preview button for local speech routes
// (Kokoro, open speech models, consented voice profiles, and designed voices).

import { useCallback, useState } from "react";
import { SPEECH_OUTPUT_GUARD_DEFAULTS, type Maya2Language } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const TRY_SENTENCE = "This is how Orvlet sounds when it reads aloud.";

/**
 * Speaks one sentence with the chosen local route and says what happened, including Kokoro's
 * espeak-ng fallback state as the CLI reported it.
 */
export function TryLocalVoiceRow({
  route,
  voice,
  language,
  profileId,
  designedVoiceId,
  guardLimits,
}: {
  route: "kokoro" | "maya2" | "voiceProfile" | "designedVoice" | "voxcpm2" | "zonos2" | "fish-s2-pro";
  voice?: string;
  language?: Maya2Language;
  profileId?: string;
  designedVoiceId?: string;
  /** The saved redraw bounds, so the result can show what the render used (row 2024). */
  guardLimits?: { maxRedraws: number; redrawBudgetMs: number };
}) {
  const platform = useOptionalPlatform();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [espeakNote, setEspeakNote] = useState<string | null>(null);
  const tryVoice = useCallback(async () => {
    if (!platform?.synthesizeLocalSpeech) return;
    setBusy(true);
    setOutcome("Rendering on this Mac…");
    setEspeakNote(null);
    try {
      const result = await platform.synthesizeLocalSpeech(
        route === "kokoro"
          ? { route, text: TRY_SENTENCE, ...(voice ? { voice } : {}) }
          : route === "maya2"
            ? { route, text: TRY_SENTENCE, ...(voice ? { voice } : {}), ...(language ? { language } : {}) }
            : route === "voxcpm2" || route === "zonos2" || route === "fish-s2-pro"
              ? { route, text: TRY_SENTENCE }
              : route === "designedVoice"
                ? { route, text: TRY_SENTENCE, voiceId: designedVoiceId ?? "" }
                : { route, text: TRY_SENTENCE, profileId: profileId ?? "" },
      );
      if (!result.ok) {
        setOutcome(result.message);
        return;
      }
      const routeLabel =
        route === "kokoro"
          ? "Kokoro"
          : route === "maya2"
            ? "Maya 2 Native"
            : route === "voxcpm2"
              ? "VoxCPM2"
              : route === "zonos2"
                ? "Zonos 2"
                : route === "fish-s2-pro"
                  ? "Fish Audio S2 Pro"
                  : route === "designedVoice"
                    ? "the designed voice"
                    : "the voice profile model";
      setOutcome(
        `Rendered ${result.seconds.toFixed(1)} s with ${routeLabel}.${
          result.guard
            ? ` Guards: ${result.guard.redraws} redraw${result.guard.redraws === 1 ? "" : "s"} of up to ${
                guardLimits?.maxRedraws ?? SPEECH_OUTPUT_GUARD_DEFAULTS.maxRedraws
              } in ${Math.round(result.guard.elapsedMs)} ms of the ${
                guardLimits?.redrawBudgetMs ?? SPEECH_OUTPUT_GUARD_DEFAULTS.redrawBudgetMs
              } ms budget (${result.guard.attempts
                .map((attempt) => `${attempt.reason}${attempt.bound ? `, ${attempt.bound}` : ""}`)
                .join(" → ")}).`
            : ""
        }`,
      );
      const notes: string[] = [];
      if (result.guard && result.guard.droppedControls.length > 0) {
        notes.push(`Delivery controls removed before the model: ${result.guard.droppedControls.map((control) => `[${control}]`).join(", ")}.`);
      }
      if (result.espeakFallback === false) {
        notes.push(
          "espeak-ng is not usable in this Python, so Kokoro skips words that are not in its dictionary instead of speaking them. Install a working espeak-ng in that Python to have them spoken.",
        );
      }
      if (notes.length > 0) setEspeakNote(notes.join(" "));
      try {
        const url = URL.createObjectURL(new Blob([result.audio.slice().buffer], { type: "audio/wav" }));
        const audio = new Audio(url);
        audio.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
        void Promise.resolve(audio.play()).catch(() => URL.revokeObjectURL(url));
      } catch {
        // No audio output here; the rendering result above is still reported.
      }
    } finally {
      setBusy(false);
    }
  }, [designedVoiceId, guardLimits, language, platform, profileId, route, voice]);
  if (!platform?.synthesizeLocalSpeech) return null;
  return (
    <SettingsRow
      label="Try this voice"
      description={
        <span>
          <span data-testid="settings-voice-local-try-result">{outcome ?? `Speaks “${TRY_SENTENCE}”. The first sentence includes loading the model.`}</span>
          {espeakNote ? (
            <span className="mt-1 block text-foreground" data-testid="settings-voice-local-espeak-note">
              {espeakNote}
            </span>
          ) : null}
        </span>
      }
      control={
        <Button
          type="button"
          size="lg"
          variant="outline"
          disabled={busy || (route === "voiceProfile" && !profileId) || (route === "designedVoice" && !designedVoiceId)}
          data-testid="settings-voice-local-try"
          onClick={() => void tryVoice()}
        >
          {busy ? "Rendering…" : "Try voice"}
        </Button>
      }
    />
  );
}
