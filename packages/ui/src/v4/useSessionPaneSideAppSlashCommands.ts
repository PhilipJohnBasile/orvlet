// Side-app slash-commands projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only builds the
// /side and /btw command entries; no pane state is written.
import { useMemo } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { ConversationSelectionReference } from "@/lib/conversationSelectionReference.js";
import type { OpenSelectionSideChatRequest } from "@/lib/workspaceSidePane.js";
import {
  shouldOfferSideSlashCommand,
  type AppSlashCommand,
} from "@/slashCommandHelpers.js";

export interface SessionPaneSideAppSlashCommandsInput {
  sessionId: string | null;
  onOpenSelectionSideChat: ((request: OpenSelectionSideChatRequest) => void) | undefined;
  selectionSideChat: boolean;
  readOnly: boolean;
  handleOpenSelectionSideConversation: (
    reference?: ConversationSelectionReference,
    forceNew?: boolean,
  ) => Promise<void>;
  intl: IntlInstance;
  cliSlashCommandNames: ReadonlySet<string>;
}

export function useSessionPaneSideAppSlashCommands({
  sessionId,
  onOpenSelectionSideChat,
  selectionSideChat,
  readOnly,
  handleOpenSelectionSideConversation,
  intl,
  cliSlashCommandNames,
}: SessionPaneSideAppSlashCommandsInput) {
  const sideAppSlashCommands = useMemo<AppSlashCommand[] | undefined>(() => {
    if (
      !sessionId ||
      !onOpenSelectionSideChat ||
      !shouldOfferSideSlashCommand({
        isDraft: sessionId === null,
        selectionSideChat,
        readOnly,
        isMobileViewport: false,
      })
    ) {
      return undefined;
    }
    const openNewSelectionSideChat = () => {
      void handleOpenSelectionSideConversation(undefined, true);
    };
    // Keywords are fixed while containing other English names, any one locale The entry down side / btw / Assistance can be found.
    // `/btw` is `/side` The equal price names, adapted to different user input habits, each on the panel independently displayed.
    const sharedKeywords = [
      "side",
      "btw",
      "side chat",
      "auxiliary",
      "Supporting Dialogue",
      "Assistance",
      "on the side",
    ];
    const description = intl.formatMessage({ id: "chat.slash.app.side.description" });
    return [
      { value: "side", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
      { value: "btw", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
    ].filter((command) => !cliSlashCommandNames.has(command.value));
  }, [
    cliSlashCommandNames,
    handleOpenSelectionSideConversation,
    intl,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    sessionId,
  ]);
  return { sideAppSlashCommands };
}
