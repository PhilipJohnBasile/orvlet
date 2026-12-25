import { getSidePaneTabTitle } from "@/app-shell/SidePaneTabTrigger.js";
import {
  getArtifactTabSearchHint,
  getArtifactTabTypeLabel,
} from "@/artifacts/artifactTabPresentation.js";
import type { WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";

export interface SidePaneTabPresentationLabels {
  /** specs/background-tasks.md; falls back to the English name when a caller omits it. */
  backgroundTasksTitle?: string;
  /** specs/agent-office.md; falls back to the English name when a caller omits it. */
  agentOfficeTitle?: string;
  /** specs/bot-rooms.md; falls back to the English name when a caller omits it. */
  workChatTitle?: string;
  /** specs/session-info-panel.md; falls back to the English name when a caller omits it. */
  sessionInfoTitle?: string;
  deviceScreenTitle?: string;
  runDebugTitle?: string;
  findInFilesTitle?: string;
  specsTitle?: string;
  notesTitle?: string;
  browserTitle: string;
  reviewTitle: string;
  codeViewerTitle: string;
  treemappingTitle: string;
  whiteboardTitle: string;
  modelTrajectoryTitle: string;
  developerToolsTitle: string;
  terminalTitle: string;
  subagentTypeLabel: string;
  subagentDirectoryTitle: string;
  selectionChatTitle: string;
  planTitle: string;
  workflowRunTitle: string;
  workflowDirectoryTitle: string;
  workflowActorTitle: string;
  workflowScriptTitle: string;
  workflowArtifactTitle: string;
}

export function getSidePaneTabSearchHint(tab: WorkspaceSidePaneTab): string {
  if (tab.type === "plan-detail") {
    return `${tab.parentSessionId} ${tab.toolCallId} plan ExitPlanMode`;
  }
  if (tab.type === "workflow-run") {
    return `${tab.workflowName ?? ""} ${tab.runId} ${tab.toolCallId} ${tab.parentSessionId} workflow run CreateWorkflow AmendWorkflow`;
  }
  if (tab.type === "workflow-directory") {
    return `${tab.parentSessionId} workflow runs directory history ended`;
  }
  if (tab.type === "workflow-actor-session") {
    // session id Also in search page: checking is often only in the hands of it (journal and journal Remember it all).
    return `${tab.actorName ?? ""} ${tab.siteId}@${tab.ordinal} ${tab.actorSessionId ?? ""} ${tab.runId} ${tab.parentSessionId} workflow subagent actor transcript`;
  }
  if (tab.type === "workflow-workspace") {
    return `${tab.workflowName ?? ""} ${tab.runId} ${tab.toolCallId} ${tab.parentSessionId} workflow script steps workspace transcript files git run`;
  }
  if (tab.type === "workflow-artifact") {
    // Products id It is the volume of the dead letters written in the script, and it is often in the hands of the user and the investigator.
    return `${tab.title ?? ""} ${tab.artifactId} ${tab.runId} ${tab.parentSessionId} workflow artifact deliverable`;
  }
  if (tab.type === "selection-side-chat") {
    return `${tab.parentSessionId} ${tab.childSessionId} ${tab.ordinal} selection side chat`;
  }
  if (tab.type === "subagent-session") {
    return `${tab.title ?? ""} ${tab.subagentType} ${tab.parentSessionId} ${tab.childSessionId}`;
  }
  if (tab.type === "subagent-directory") {
    return `${tab.rootSessionId} ${tab.parentSessionId} subagent directory`;
  }
  if (tab.type === "browser") return tab.initialUrl ?? "";
  if (tab.type === "browser-use") {
    return `${tab.title ?? ""} ${tab.sessionId} browser use`;
  }
  if (tab.type === "git") return "git diff";
  if (tab.type === "work-chat") return "work chat bots rooms channels messenger teammates";
  if (tab.type === "treemapping") return "file activity diff map treemapping";
  if (tab.type === "find-in-files") return "find in files search replace grep";
  if (tab.type === "specs") return "specs spec graph frontmatter tree";
  if (tab.type === "notes") return "notes pages subpages markdown notebook";
  if (tab.type === "whiteboard") return `${tab.title} whiteboard canvas draw sketch`;
  if (tab.type === "model-trajectory") {
    return `${tab.title ?? ""} ${tab.taskId} model trajectory call io`;
  }
  if (tab.type === "developer-tools") {
    return "developer tools token debug network status request response headers";
  }
  if (tab.type === "run-debug") return "run and debug debugger breakpoints call stack variables tests test explorer";
  if (tab.type === "terminal" || tab.type === "bash-output")
    return `${tab.title} terminal shell command`;
  if (tab.type === "background-tasks") {
    return `${tab.rootSessionId} background tasks running commands dev servers agents workflows`;
  }
  if (tab.type === "agent-office") {
    return `${tab.rootSessionId} agent office pixel office agents subagents rooms roster`;
  }
  if (tab.type === "session-info") {
    return `${tab.rootSessionId} session info context window tokens compact connectors outputs changes servers background`;
  }
  if (tab.type === "device-screen") {
    return `${tab.deviceName ?? ""} ${tab.deviceId ?? ""} device screen simulator emulator phone`;
  }
  if (tab.type === "artifact") return getArtifactTabSearchHint(tab);
  return tab.source.path ?? tab.source.title;
}

export function getLocalizedSidePaneTabTitle(
  tab: WorkspaceSidePaneTab,
  labels: SidePaneTabPresentationLabels,
): string {
  return getSidePaneTabTitle(tab, (descriptor) => {
    const titleByMessageId: Record<string, string> = {
      "browser.title": labels.browserTitle,
      "sidePane.review": labels.reviewTitle,
      "codeViewer.title": labels.codeViewerTitle,
      "treemapping.title": labels.treemappingTitle,
      "whiteboard.title": labels.whiteboardTitle,
      "modelTrajectory.title": labels.modelTrajectoryTitle,
      "developerTools.title": labels.developerToolsTitle,
      "terminal.title": labels.terminalTitle,
      "sidePane.subagent": labels.subagentTypeLabel,
      "sidePane.subagentDirectory": labels.subagentDirectoryTitle,
      "sidePane.selectionChat": labels.selectionChatTitle,
      "planTool.panel.planTab": labels.planTitle,
      "sidePane.workflowRun": labels.workflowRunTitle,
      "sidePane.workflowActor": labels.workflowActorTitle,
      "sidePane.workflowScript": labels.workflowScriptTitle,
      "sidePane.workflowArtifact": labels.workflowArtifactTitle,
      "sidePane.backgroundTasks": labels.backgroundTasksTitle ?? "Background tasks",
      "sidePane.agentOffice": labels.agentOfficeTitle ?? "Agent Office",
      "sidePane.sessionInfo": labels.sessionInfoTitle ?? "Session info",
      "sidePane.deviceScreen": labels.deviceScreenTitle ?? "Device screen",
      "sidePane.runDebug": labels.runDebugTitle ?? "Run and Debug",
      "sidePane.findInFiles": labels.findInFilesTitle ?? "Find in files",
      "sidePane.specs": labels.specsTitle ?? "Specs",
      "sidePane.notes": labels.notesTitle ?? "Notes",
    };
    return titleByMessageId[descriptor.id] ?? descriptor.id;
  });
}

export function getSidePaneTabTypeLabel(
  tab: WorkspaceSidePaneTab,
  labels: SidePaneTabPresentationLabels,
): string {
  if (tab.type === "plan-detail") return labels.planTitle;
  if (tab.type === "workflow-run") return labels.workflowRunTitle;
  if (tab.type === "workflow-directory") return labels.workflowDirectoryTitle;
  if (tab.type === "workflow-actor-session") return labels.workflowActorTitle;
  if (tab.type === "workflow-workspace") return labels.workflowScriptTitle;
  if (tab.type === "workflow-artifact") return labels.workflowArtifactTitle;
  if (tab.type === "selection-side-chat") return labels.selectionChatTitle;
  if (tab.type === "subagent-session") {
    return tab.subagentType.trim() || labels.subagentTypeLabel;
  }
  if (tab.type === "subagent-directory") return labels.subagentDirectoryTitle;
  if (tab.type === "browser" || tab.type === "browser-use") return labels.browserTitle;
  if (tab.type === "git") return labels.reviewTitle;
  if (tab.type === "work-chat") return labels.workChatTitle ?? "Work chat";
  if (tab.type === "treemapping") return labels.treemappingTitle;
  if (tab.type === "whiteboard") return labels.whiteboardTitle;
  if (tab.type === "model-trajectory") return labels.modelTrajectoryTitle;
  if (tab.type === "developer-tools") return labels.developerToolsTitle;
  if (tab.type === "run-debug") return labels.runDebugTitle ?? "Run and Debug";
  if (tab.type === "find-in-files") return labels.findInFilesTitle ?? "Find in files";
  if (tab.type === "specs") return labels.specsTitle ?? "Specs";
  if (tab.type === "notes") return labels.notesTitle ?? "Notes";
  if (tab.type === "terminal" || tab.type === "bash-output") return labels.terminalTitle;
  if (tab.type === "background-tasks") return labels.backgroundTasksTitle ?? "Background tasks";
  if (tab.type === "agent-office") return labels.agentOfficeTitle ?? "Agent Office";
  if (tab.type === "session-info") return labels.sessionInfoTitle ?? "Session info";
  if (tab.type === "device-screen") return labels.deviceScreenTitle ?? "Device screen";
  if (tab.type === "artifact") return getArtifactTabTypeLabel(tab);
  return labels.codeViewerTitle;
}
