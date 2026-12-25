import {
  localTranscriptionCommandSchema,
  speechPreferencesSchema,
  transcriptionCatalogSchema,
  type LocalTranscriptionBridge,
  type LocalTranscriptionCommand,
  type LocalTranscriptionPort,
} from "@orvlet/shared/local-transcription";

/** No IPC or native work at construction. Every operation has an abortable sender-scoped ID. */
export function createDesktopLocalTranscription(
  bridge: LocalTranscriptionBridge,
): LocalTranscriptionPort {
  const ownerKey = crypto.randomUUID();
  let connected: Promise<unknown> | undefined;
  const send = (command: LocalTranscriptionCommand) =>
    bridge.localTranscriptionCommand(localTranscriptionCommandSchema.parse(command));
  const call = async (
    kind: "catalog" | "preferences" | "verify" | "download" | "select",
    signal: AbortSignal,
    modelId?: string,
    language?: string,
  ) => {
    signal.throwIfAborted();
    connected ??= send({ kind: "open", ownerKey, operationId: crypto.randomUUID() })
      .then((result) => {
        if (result !== true) throw new Error("The native speech setup owner was not admitted.");
        return result;
      })
      .catch((error) => {
        connected = undefined;
        throw error;
      });
    await connected;
    signal.throwIfAborted();
    const operationId = crypto.randomUUID();
    const cancel = () => {
      void send({ kind: "cancel", ownerKey, operationId }).catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = await send({
        kind,
        ownerKey,
        operationId,
        ...(modelId ? { modelId } : {}),
        ...(language ? { language } : {}),
      } as LocalTranscriptionCommand);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  return {
    ownerKey,
    catalog: async (signal) => transcriptionCatalogSchema.parse(await call("catalog", signal)),
    speechPreferences: async (signal) =>
      speechPreferencesSchema.parse(await call("preferences", signal)),
    verify: async (modelId, signal) => (await call("verify", signal, modelId)) === true,
    download: async (modelId, signal) => {
      if ((await call("download", signal, modelId)) !== true)
        throw new Error("The OS speech asset could not be installed.");
    },
    select: async (modelId, language, signal) => {
      if ((await call("select", signal, modelId, language)) !== true)
        throw new Error("The speech asset could not be selected.");
    },
  };
}
