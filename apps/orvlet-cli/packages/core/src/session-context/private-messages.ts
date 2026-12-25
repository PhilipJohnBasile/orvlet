// Messages shown to the user only (specs/composer-context-references.md, "Private shell messages").
// The predicate lives in @orvlet/shared so the runtime, the Host and the renderer apply the same
// rule; the runtime reads stored messages for a model only through `readModelVisibleMessages`.
import type { MessageWithParts, SessionId, SessionStorePort } from "@orvlet/contracts";
import { modelVisibleMessages } from "@orvlet/shared";

export {
  isPrivateComposerMessage,
  isPrivateShellMessage,
  modelVisibleMessages,
  PRIVATE_COMPOSER_MESSAGE_SOURCES,
  PRIVATE_SHELL_MESSAGE_SOURCE,
  PRIVATE_SHELL_SESSION_TITLE,
  SHELL_ONLY_ROW_SOURCE,
} from "@orvlet/shared";

/** @deprecated Same as `modelVisibleMessages`. */
export const withoutPrivateComposerMessages = modelVisibleMessages;

/**
 * The session's stored messages a model may receive (private rows removed). A store failure reads as
 * no messages, which every caller treats as "no transcript facts".
 */
export async function readModelVisibleMessages(
  store: Pick<SessionStorePort, "messages"> | undefined,
  sessionID: SessionId,
): Promise<MessageWithParts[]> {
  if (!store?.messages) return [];
  const messages = await store.messages({ sessionID }).catch(() => [] as MessageWithParts[]);
  return modelVisibleMessages(messages);
}
