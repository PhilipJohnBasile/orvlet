// Messages shown to people only (specs/composer-context-references.md, "Private shell messages"):
// every part of a private `!!command` and the carrier rows of shell-only `!command` messages. Every
// path that gives stored messages to a model (in the agent runtime, the Host and the renderer)
// skips them through `modelVisibleMessages`.

/** The source of a private `!!command`'s user message and of its Bash row. */
export const PRIVATE_SHELL_MESSAGE_SOURCE = "composer_shell_private";
/** The source of a shell-only `!command`'s Bash row (its output reaches the model as a reminder). */
export const SHELL_ONLY_ROW_SOURCE = "composer_shell";

export const PRIVATE_COMPOSER_MESSAGE_SOURCES: ReadonlySet<string> = new Set([
  SHELL_ONLY_ROW_SOURCE,
  PRIVATE_SHELL_MESSAGE_SOURCE,
]);

/** The title of a session whose first message is a private command (never the command text). */
export const PRIVATE_SHELL_SESSION_TITLE = "Shell command";

type PrivateMessageInfo = {
  semantics?: { source?: string | undefined; providerVisibility?: string | undefined } | undefined;
};

/** A message that no model may receive: provider-hidden, from the composer's shell commands. */
export function isPrivateComposerMessage(info: PrivateMessageInfo): boolean {
  const semantics = info.semantics;
  return (
    semantics?.providerVisibility === "hidden" &&
    semantics.source !== undefined &&
    PRIVATE_COMPOSER_MESSAGE_SOURCES.has(semantics.source)
  );
}

/**
 * A private `!!command`'s own rows (its message and its Bash row). People see them where the task is
 * shown to its owner; publishing, export and shared views leave them out (the spec's "Sharing").
 */
export function isPrivateShellMessage(info: PrivateMessageInfo): boolean {
  return (
    info.semantics?.providerVisibility === "hidden" && info.semantics.source === PRIVATE_SHELL_MESSAGE_SOURCE
  );
}

/** The messages a model may receive. Use this wherever stored messages become model input. */
export function modelVisibleMessages<T extends { info: PrivateMessageInfo }>(messages: readonly T[]): T[] {
  return messages.filter((message) => !isPrivateComposerMessage(message.info));
}

/**
 * A message that is only `!!<command>` on one line, without attachments: the command runs and its
 * output is shown to the user only. Neither the message nor the output is ever sent to a model. The
 * runtime decides with this rule, and the Host's projection marks the row `privateShell` with it.
 */
export function isPrivateShellCommandText(text: string, attachmentCount = 0): boolean {
  if (attachmentCount > 0) return false;
  const trimmed = text.trim();
  return /^!!\S/u.test(trimmed) && !/[\r\n]/u.test(trimmed);
}

/**
 * Conversation rows that may leave the owner's view (export, publishing, task bundles, `/collab`,
 * the MCP bridge, messaging channels, Quick Entry): every row marked `privateShell`, and every row of
 * a turn whose user row is marked, is left out, so neither the command nor its Bash row and output
 * are shared, even when a window starts inside the turn.
 */
export function withoutPrivateShellRows<T extends { kind: string; turnId: string; privateShell?: boolean }>(
  rows: readonly T[],
): T[] {
  const privateTurns = new Set(
    rows.filter((row) => row.kind === "userInput" && row.privateShell === true).map((row) => row.turnId),
  );
  return rows.filter((row) => row.privateShell !== true && !privateTurns.has(row.turnId));
}

/** The messages that may leave the owner's view (publishing, export, collaboration). */
export function withoutPrivateShellMessages<T extends { info: PrivateMessageInfo }>(messages: readonly T[]): T[] {
  return messages.filter((message) => !isPrivateShellMessage(message.info));
}
