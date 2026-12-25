// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { memo, useMemo } from "react";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type {
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  SubagentSessionSidePaneTab,
} from "@/lib/workspaceSidePane.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";
import { SessionPane } from "@/v4/SessionPane.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  UnifiedAuxThreadViewer,
  type AuxThreadTabSummary,
} from "./UnifiedAuxThreadViewer.js";

export const SubagentSessionSidePane = memo(function SubagentSessionSidePane({
  tab,
  focused,
  auxTabs,
  onSelectAuxTab,
  onReturnToParentThread,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenBackgroundBash,
}: {
  tab: SubagentSessionSidePaneTab;
  focused: boolean;
  auxTabs?: readonly AuxThreadTabSummary[];
  onSelectAuxTab?: (tabId: string) => void;
  onReturnToParentThread?: (parentSessionId: string) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  return (
    <UnifiedAuxThreadViewer
      kind="subagent"
      activeTabId={tab.id}
      title={tab.title || "Subagent"}
      workspacePath={tab.workspacePath}
      workspaceIdentity={tab.workspaceIdentity}
      parentSessionId={tab.rootSessionId}
      childSessionId={tab.childSessionId}
      auxTabs={auxTabs}
      onSelectAuxTab={onSelectAuxTab}
      onReturnToParentThread={onReturnToParentThread}
    >
      <V4PaneConversationProvider scope={scope}>
        <SessionPane
          paneId={tab.id}
          sessionId={tab.childSessionId}
          rootSessionId={tab.rootSessionId}
          readOnly
          allowWorkspaceFileRewind
          focused={focused}
          workspacePath={tab.workspacePath}
          workspaceIdentity={tab.workspaceIdentity}
          remoteSessionId={tab.remoteSessionId}
          onOpenBrowserUrl={onOpenBrowserUrl}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
          onOpenSubagentSession={onOpenSubagentSession}
          onOpenBackgroundBash={onOpenBackgroundBash}
        />
      </V4PaneConversationProvider>
    </UnifiedAuxThreadViewer>
  );
});
