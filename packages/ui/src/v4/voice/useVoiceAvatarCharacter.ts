// The voice avatar's VRM character (specs/voice-avatar.md, "VRM 3D character from disk"): its
// metadata and bytes read from Main through IPlatformService, and the Choose / Use face actions.
// Main owns the file; this hook only holds the bytes it was handed while the avatar is shown.
import { useCallback, useEffect, useState } from "react";
import type { IPlatformService, VoiceAvatarCharacter } from "@orvlet/shared";

export interface VoiceAvatarCharacterControls {
  /** False where the platform cannot keep a character (web, phone). */
  available: boolean;
  character: VoiceAvatarCharacter | null;
  bytes: Uint8Array | null;
  busy: boolean;
  message: string | null;
  choose(): void;
  remove(): void;
  /** The renderer could not show the character: show the face and say so. */
  failed(): void;
}

const SHOW_FAILED = "This 3D character could not be shown; showing the face instead.";

export function useVoiceAvatarCharacter(platform: IPlatformService | null | undefined, active: boolean): VoiceAvatarCharacterControls {
  const available = Boolean(platform?.chooseVoiceAvatarCharacter && platform.readVoiceAvatarCharacter && platform.getVoiceAvatarCharacter);
  const [character, setCharacter] = useState<VoiceAvatarCharacter | null>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!platform?.getVoiceAvatarCharacter || !platform.readVoiceAvatarCharacter) return;
    const current = await platform.getVoiceAvatarCharacter().catch(() => null);
    setCharacter(current);
    setBytes(current ? await platform.readVoiceAvatarCharacter().catch(() => null) : null);
  }, [platform]);
  useEffect(() => {
    // The bytes are held only while the avatar is shown.
    if (!active) {
      setBytes(null);
      return;
    }
    void load();
  }, [active, load]);
  const choose = useCallback(() => {
    if (!platform?.chooseVoiceAvatarCharacter) return;
    setBusy(true);
    setMessage(null);
    void platform
      .chooseVoiceAvatarCharacter()
      .then(async (result) => {
        if (result.ok) await load();
        else if (result.problem !== "cancelled") setMessage(result.message);
      })
      .catch(() => setMessage("The character file could not be read."))
      .finally(() => setBusy(false));
  }, [load, platform]);
  const remove = useCallback(() => {
    if (!platform?.removeVoiceAvatarCharacter) return;
    setBusy(true);
    void platform
      .removeVoiceAvatarCharacter()
      .then(() => {
        setCharacter(null);
        setBytes(null);
        setMessage(null);
      })
      .finally(() => setBusy(false));
  }, [platform]);
  const failed = useCallback(() => {
    setBytes(null);
    setMessage(SHOW_FAILED);
  }, []);
  return { available, character, bytes, busy, message, choose, remove, failed };
}
