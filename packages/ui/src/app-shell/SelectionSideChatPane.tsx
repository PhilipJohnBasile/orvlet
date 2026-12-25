// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { memo, useCallback, useMemo } from "react";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { SelectionSideChatPaneTab } from "@/lib/workspaceSidePane.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionPane } from "@/v4/SessionPane.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  UnifiedAuxThreadViewer,
  type AuxThreadTabSummary,
} from "./UnifiedAuxThreadViewer.js";

export const SelectionSideChatPane = memo(function SelectionSideChatPane({
  tab,
  focused,
  auxTabs,
  onSelectAuxTab,
  onReturnToParentThread,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
  onUnavailable,
}: {
  tab: SelectionSideChatPaneTab;
  focused: boolean;
  auxTabs?: readonly AuxThreadTabSummary[];
  onSelectAuxTab?: (tabId: string) => void;
  onReturnToParentThread?: (parentSessionId: string) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onUnavailable: (tabId: string) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );
  // Keep onUnavailable stable by tab id so parent re-renders do not thrash pane subscriptions.
  const handleUnavailable = useCallback(() => onUnavailable(tab.id), [onUnavailable, tab.id]);
  return (
    <UnifiedAuxThreadViewer
      kind="side-chat"
      activeTabId={tab.id}
      title={`Side chat ${tab.ordinal}`}
      workspacePath={tab.workspacePath}
      workspaceIdentity={tab.workspaceIdentity}
      parentSessionId={tab.parentSessionId}
      childSessionId={tab.childSessionId}
      auxTabs={auxTabs}
      onSelectAuxTab={onSelectAuxTab}
      onReturnToParentThread={onReturnToParentThread}
    >
      <V4PaneConversationProvider scope={scope}>
        <SessionPane
          paneId={tab.id}
          sessionId={tab.childSessionId}
          rootSessionId={tab.parentSessionId}
          selectionSideChat
          focused={focused}
          workspacePath={tab.workspacePath}
          workspaceIdentity={tab.workspaceIdentity}
          remoteSessionId={tab.remoteSessionId}
          onOpenBrowserUrl={onOpenBrowserUrl}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
          onSelectionSideChatUnavailable={handleUnavailable}
        />
      </V4PaneConversationProvider>
    </UnifiedAuxThreadViewer>
  );
});
