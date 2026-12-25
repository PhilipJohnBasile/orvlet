// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Shared types for SessionPane concern controllers (row 3494).

import type { SessionCreateSource } from "@orvlet/shared";
import type {
  CommandAck,
  CommandEnvelope,
  CommandType,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import type { ConversationComposerSendOptions } from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import type { resolveMessageStreamDisplaySettings } from "../messageStreamDisplaySettings.js";
import type { resolveModelSelectionView } from "../modelSelectionView.js";

export type SessionPaneDispatchCommand = (
  type: CommandType,
  payload: Record<string, unknown>,
  targetSessionId: string | null,
  baseRevision?: number,
  baseLogEpoch?: string,
  onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
  sessionCreateSource?: SessionCreateSource,
) => Promise<CommandAck>;

export type SessionPaneDraftCreatedHandler = (
  createdSessionId: string,
  groupedDraftTask: GroupedDraftTaskState | null | undefined,
  createSource?: SessionCreateSource,
  messageId?: string,
) => void;

export interface SessionPaneConfigCommandBarrier {
  enqueue<T>(command: () => Promise<T>): Promise<T>;
}

export interface SessionPanePrewarmBindingLike {
  sessionId: string;
  beginPromotion: () => boolean;
  promote: () => void;
  discard: () => void;
}

export type SessionPaneLocalTextCommandResult =
  | "sent"
  | "blocked"
  | Promise<"sent" | "blocked">
  | null
  | undefined;

export interface SessionPaneAttachmentAwareSlashCommandHandler {
  handleCommandText: (text: string, attachmentCount: number) => SessionPaneLocalTextCommandResult;
}

export type SessionPaneDraftConfigControl = ReturnType<typeof useDraftConfigControl>;
export type SessionPaneDraftConfig = SessionPaneDraftConfigControl["draftConfig"];
export type SessionPaneDraftSwitchMode = SessionPaneDraftConfigControl["handleDraftSwitchMode"];
export type SessionPaneModelSelectionView = ReturnType<
  typeof resolveModelSelectionView
>["modelSelectionView"];
export type SessionPaneFollowupMode = ReturnType<
  typeof resolveMessageStreamDisplaySettings
>["appFollowupMode"];
export type SessionPaneSendSubmission = ComposerSubmissionConfig & {
  outputSchema?: ConversationComposerSendOptions["outputSchema"];
};
