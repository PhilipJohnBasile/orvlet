import type { AttachmentRef } from "../orvlet-protocol-v4/index.js";
export interface ChannelTaskInput {
  text: string;
  mode: "build";
  planEnabled: boolean;
}

/**
 * The first input of a task started from a chat, and every follow-up's intent: Ask before changes,
 * with plan mode only when the chat chose `/mode plan` inside the owner's allowlist (row 1620).
 */
export function channelTaskInput(text: string, planEnabled = false): ChannelTaskInput {
  return { text, mode: "build", planEnabled: planEnabled === true };
}

type ModelSelectionInput = { providerId: string; modelId: string; options?: { reasoningLevel: string } };

/**
 * The first input of a task started from a device: always Ask before changes with plan mode off,
 * the same cap as a task started from a chat (`channelTaskInput`), plus the chosen model if any.
 */
export function remoteStartFirstInput(
  prompt: string,
  model?: { provider: string; model: string; reasoningLevel?: string },
  files?: readonly { path: string; fileName: string; mime: string; bytes: number }[],
): ChannelTaskInput & { modelSelection?: ModelSelectionInput; attachments?: AttachmentRef[] } {
  return {
    ...channelTaskInput(prompt),
    // Files the phone attached (row 3161): the staged local paths, as for a reply's attachments.
    ...(files?.length ? { attachments: files.map((file) => ({ ref: file.path, fileName: file.fileName, mime: file.mime, bytes: file.bytes })) } : {}),
    ...(model
      ? {
          modelSelection: {
            providerId: model.provider,
            modelId: model.model,
            ...(model.reasoningLevel ? { options: { reasoningLevel: model.reasoningLevel } } : {}),
          },
        }
      : {}),
  };
}
