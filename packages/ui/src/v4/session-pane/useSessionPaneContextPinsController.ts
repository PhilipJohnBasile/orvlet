// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Workspace context pins and test-run log/diagnostics pinning for SessionPane
// (row 3494).

import { useWorkspaceContextPins } from "@/composer-pins/contextPinStore.js";
import type { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useTestExplorerSnapshot } from "@/run-debug/useRunDebug.js";
import { resolveLatestTestRun } from "../latestTestRun.js";
import { resolveTestExplorerService } from "../testExplorerService.js";
import { useSessionPaneContextPins } from "../useSessionPaneContextPins.js";
import { useSessionPaneExpandPinnedContext } from "../useSessionPaneExpandPinnedContext.js";
import { useSessionPaneHandlePinDiagnostics } from "../useSessionPaneHandlePinDiagnostics.js";
import { useSessionPaneHandlePinTestLog } from "../useSessionPaneHandlePinTestLog.js";
import { useSessionPaneTestTarget } from "../useSessionPaneTestTarget.js";

type ServicesShape = ReturnType<typeof useServices>;

export interface SessionPaneContextPinsControllerInput {
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  fileService: ServicesShape["fileService"];
}

export function useSessionPaneContextPinsController({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  workspaceKey,
  fileService,
}: SessionPaneContextPinsControllerInput) {
  const contextPins = useWorkspaceContextPins(workspacePath, workspaceKey);
  const runDebugResolution = useWorkspaceServicesResolution(
    workspacePath,
    remoteSessionId,
    workspaceIdentity,
  );
  const { testExplorerService } = resolveTestExplorerService({ runDebugResolution });
  const { testTarget } = useSessionPaneTestTarget({
    workspacePath,
    workspaceIdentity,
  });
  const testSnapshot = useTestExplorerSnapshot(
    testExplorerService,
    testExplorerService ? testTarget : null,
  );
  const { latestTestRun } = resolveLatestTestRun({ testSnapshot });
  const { addContextPin, removeContextPin } = useSessionPaneContextPins({
    workspacePath,
    workspaceKey,
  });
  const { expandPinnedContext } = useSessionPaneExpandPinnedContext({
    workspacePath,
    workspaceIdentity,
    contextPins,
    fileService,
    testSnapshot,
  });
  const { handlePinDiagnostics } = useSessionPaneHandlePinDiagnostics({ addContextPin });
  const { handlePinTestLog } = useSessionPaneHandlePinTestLog({ latestTestRun, addContextPin });

  return {
    contextPins,
    latestTestRun,
    addContextPin,
    removeContextPin,
    expandPinnedContext,
    handlePinDiagnostics,
    handlePinTestLog,
  };
}
