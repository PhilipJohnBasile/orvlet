import { useEffect, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot } from "lexical";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** A message whose first line starts with `!<command>` runs that command first (specs/composer-context-references.md). */
export function isShellCommandMessage(text: string): boolean {
  return /^!\S/u.test(text.trimStart());
}

/**
 * Only `!<command>` on one line: the command runs, its output joins the conversation, and no model
 * turn follows. Mirrors `isShellOnlyComposerMessage` of the runtime (which also requires no attachments).
 */
export function isShellOnlyCommandMessage(text: string): boolean {
  const trimmed = text.trim();
  return /^!(?!!)\S/u.test(trimmed) && !/[\r\n]/u.test(trimmed);
}

/**
 * Only `!!<command>` on one line: the command runs and its output is shown to the user only; nothing
 * is sent to a model. Mirrors `isPrivateShellComposerMessage` of the runtime.
 */
export function isPrivateShellCommandMessage(text: string): boolean {
  const trimmed = text.trim();
  return /^!!\S/u.test(trimmed) && !/[\r\n]/u.test(trimmed);
}

type HintKind = "none" | "shell" | "shellOnly" | "private" | "privateNotCommand";

export function shellCommandHintKind(text: string): HintKind {
  if (!isShellCommandMessage(text)) return "none";
  if (text.trimStart().startsWith("!!")) {
    return isPrivateShellCommandMessage(text) ? "private" : "privateNotCommand";
  }
  return isShellOnlyCommandMessage(text) ? "shellOnly" : "shell";
}

const HINT_MESSAGE_IDS: Record<Exclude<HintKind, "none">, string> = {
  shell: "chat.composer.shellCommandHint",
  shellOnly: "chat.composer.shellOnlyCommandHint",
  private: "chat.composer.privateShellCommandHint",
  privateNotCommand: "chat.composer.privateShellMultilineHint",
};

/**
 * Shows what a leading `!` does while the message starts with it. Display only: the text is sent
 * unchanged and the agent runs the command through Bash.
 */
export function ShellCommandHintPlugin() {
  const [editor] = useLexicalComposerContext();
  const { intl } = useOrvletIntl();
  const [kind, setKind] = useState<HintKind>("none");

  useEffect(
    () =>
      editor.registerUpdateListener(({ editorState }) => {
        editorState.read(() => {
          const next = shellCommandHintKind($getRoot().getTextContent());
          setKind((current) => (current === next ? current : next));
        });
      }),
    [editor],
  );

  if (kind === "none") return null;
  return (
    <div
      className="pointer-events-none absolute -top-5 right-0 text-ui-xs text-foreground-subtle"
      data-testid="composer-shell-command-hint"
      data-shell-only={kind === "shellOnly" ? "true" : "false"}
      data-shell-kind={kind}
    >
      {intl.formatMessage({ id: HINT_MESSAGE_IDS[kind] })}
    </div>
  );
}
