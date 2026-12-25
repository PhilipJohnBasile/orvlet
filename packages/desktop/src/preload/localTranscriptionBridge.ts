import {
  LOCAL_TRANSCRIPTION_CHANNEL,
  localTranscriptionCommandSchema,
  type LocalTranscriptionBridge,
} from "@orvlet/shared/local-transcription";

/** Small contextBridge surface: validate every command before sending it to Main. */
export function createLocalTranscriptionBridge(
  invoke: (channel: string, command: unknown) => Promise<unknown>,
): LocalTranscriptionBridge {
  return {
    localTranscriptionCommand: (command) =>
      invoke(LOCAL_TRANSCRIPTION_CHANNEL, localTranscriptionCommandSchema.parse(command)),
  };
}
