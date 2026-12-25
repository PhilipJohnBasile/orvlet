// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Speech settings: maya-research/maya2-native (row 2717, specs/model-watch-oct-2026.md, specs/maya2-native-mlx.md): the model card,
// the cloning consent prompt (cloning stays off until the speaker's consent statement is accepted; only named voices run today) and a
// synthesis test that speaks a sentence in a named voice with the MLX port on this Mac.
import { useCallback, useState } from "react";
import { VOICE_PROFILE_CONSENT_STATEMENT, watchModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

/** The test sentence, Hindi (the model's strongest language): "Hello, your order will arrive tomorrow." */
const MAYA2_TEST = { text: "नमस्ते, आपका ऑर्डर कल पहुँच जाएगा।", voice: "Ahana", language: "hi" } as const;

export function Maya2NativeRow() {
  const model = watchModel("maya2-native");
  const platform = useOptionalPlatform();
  const [consented, setConsented] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const trySynthesis = useCallback(async () => {
    if (!platform?.synthesizeLocalSpeech) return;
    setBusy(true);
    setOutcome("Rendering on this Mac (the first run loads the model)…");
    try {
      const result = await platform.synthesizeLocalSpeech({ route: "maya2", ...MAYA2_TEST });
      if (!result.ok) {
        setOutcome(result.message);
        return;
      }
      setOutcome(`Rendered ${result.seconds.toFixed(1)} s of ${MAYA2_TEST.language} speech in the ${MAYA2_TEST.voice} voice with Maya 2 Native (${result.sampleRate} Hz).`);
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
  }, [platform]);
  if (!model) return null;
  return (
    <SettingsGroupCard>
      <div className="space-y-2 px-4 py-3" data-testid="settings-maya2-native">
        <div className="text-ui-base font-medium text-foreground">{model.name} ({model.license.name})</div>
        <p className="text-ui-sm text-foreground-subtle">{model.task}. {model.summary}</p>
        <label className="flex items-start gap-2 text-ui-sm text-foreground">
          <Checkbox checked={consented} onCheckedChange={(value) => setConsented(value === true)} data-testid="settings-maya2-consent" aria-label="Voice cloning consent" />
          <span>Allow voice cloning with this model. {VOICE_PROFILE_CONSENT_STATEMENT}</span>
        </label>
        <p className="text-ui-sm text-foreground-subtle" data-testid="settings-maya2-status">
          {consented ? "Consent noted for this window only; nothing is stored or recorded." : "Cloning is off until the speaker consents."} {model.engineSupport}
        </p>
        {platform?.synthesizeLocalSpeech ? (
          <div className="flex items-center gap-3">
            <Button type="button" size="lg" variant="outline" disabled={busy} data-testid="settings-maya2-try" onClick={() => void trySynthesis()}>
              {busy ? "Rendering…" : "Try Maya 2"}
            </Button>
            <span className="text-ui-sm text-foreground-subtle" data-testid="settings-maya2-try-result">{outcome ?? "Speaks a Hindi sentence in the Ahana voice. Choose the Maya 2 Native folder above first."}</span>
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
