import { useEffect, useMemo, useSyncExternalStore } from "react";
import { LocalTranscriptionSetup } from "@orvlet/services/local-transcription-setup";
import { useOptionalPlatform } from "./usePlatform.js";

/** Each platform/connection owner gets a fresh setup operation and abort fence. */
export function useLocalTranscriptionSetup() {
  const platform = useOptionalPlatform();
  const setup = useMemo(
    () => new LocalTranscriptionSetup(platform?.localTranscription),
    [platform, platform?.localTranscription, platform?.localTranscription?.ownerKey],
  );
  useEffect(() => () => setup.dispose(), [setup]);
  const state = useSyncExternalStore(setup.subscribe, setup.getSnapshot, setup.getSnapshot);
  return { setup, state };
}
