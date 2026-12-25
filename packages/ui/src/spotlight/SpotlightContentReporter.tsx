import { useEffect } from "react";
import {
  SPOTLIGHT_MAX_TASKS_PER_PROJECT,
  isValidSpotlightOpaqueId,
  type SpotlightProjectReport,
} from "@orvlet/shared/shortcuts-spotlight";
import type { AgentManagerGroup } from "@/agent-manager/agentManagerModel.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { useKnowledgeCollections } from "@/settings/knowledge/useKnowledgeCollections.js";
import {
  MEETING_NOTE_FILENAME_PATTERN,
  canonicalSpotlightWorkspaceKey,
  computeMeetingNoteSpotlightId,
  formatArtifactSpotlightItemId,
  isLocalSpotlightWorkspace,
} from "./spotlightContentIds.js";

const LIMIT = 12;
const REPORT_DELAY_MS = 2_000;

function label(value: string, max: number): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, max);
}

function metadata(id: string, title: string, updatedAt?: number): SpotlightProjectReport["tasks"][number] {
  return {
    taskId: id,
    title: label(title, 500),
    ...(updatedAt !== undefined && Number.isSafeInteger(updatedAt) && updatedAt >= 0 ? { updatedAt } : {}),
  };
}

/** Projects local metadata through the existing report channel while the additional opt-in is on. */
export function SpotlightContentReporter({ groups }: { groups: readonly AgentManagerGroup[] }) {
  const platform = useOptionalPlatform();
  const services = useOptionalBaseWorkspaceServices();
  const artifacts = services?.artifactService;
  const files = services?.fileService;
  const { listing } = useKnowledgeCollections(null);

  useEffect(() => {
    if (!listing || listing.storeError || listing.remoteWorkspace) return undefined;
    const collections = listing.collections
      .filter((collection) => isValidSpotlightOpaqueId(collection.id))
      .slice(0, SPOTLIGHT_MAX_TASKS_PER_PROJECT)
      .map((collection) => metadata(collection.id, collection.name, collection.lastIndexedAt));
    const timer = setTimeout(() => platform?.reportSpotlightTasks?.({
      projects: [],
      content: { knowledgeCollections: [{ workspaceKey: "global", projectName: "", tasks: collections }] },
    }), REPORT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [listing, platform]);

  useEffect(() => {
    if (!platform?.reportSpotlightTasks || (!artifacts && !files)) return undefined;
    let disposed = false;
    const targets = new Map<string, {
      id: string;
      name: string;
      updated: number;
      workspace?: { key: string; path: string };
    }>();
    for (const group of groups) {
      if (group.isRemote) continue;
      for (const entry of group.entries) {
        const localTask = isLocalSpotlightWorkspace(
          {
            workspacePath: entry.workspacePath,
            workspaceIdentity: entry.workspaceIdentity,
            remoteSessionId: entry.remoteSessionId,
            ...(group.isNoProject ? { workspacePurpose: "conversation" } : {}),
          },
          { allowNoProject: true },
        );
        if (localTask && isValidSpotlightOpaqueId(entry.taskId)) {
          targets.set(entry.taskId, {
            id: entry.taskId,
            name: label(group.label, 200),
            updated: entry.lastActivityAt,
            ...(!group.isNoProject && entry.workspacePath.startsWith("/") ? {
              workspace: {
                key: canonicalSpotlightWorkspaceKey(entry),
                path: entry.workspacePath,
              },
            } : {}),
          });
        }
      }
    }
    const recent = [...targets.values()].sort((a, b) => b.updated - a.updated).slice(0, LIMIT);
    const timer = setTimeout(() => {
      void (async () => {
        const meetingNotes: SpotlightProjectReport[] = [];
        const generalArtifacts: SpotlightProjectReport[] = [];
        const visited = new Set<string>();
        for (const target of recent) {
          if (disposed) return;
          if (artifacts) {
            try {
              const rows = await artifacts.listArtifacts({ taskId: target.id });
              const items: SpotlightProjectReport["tasks"] = [];
              for (const artifact of rows) {
                const id = formatArtifactSpotlightItemId(target.id, artifact.artifactId);
                if (id) items.push(metadata(id, artifact.title, artifact.updatedAt));
                if (items.length >= SPOTLIGHT_MAX_TASKS_PER_PROJECT) break;
              }
              generalArtifacts.push({ workspaceKey: target.id, projectName: target.name, tasks: items });
            } catch {
              logger.warn("[spotlight] local artifact metadata could not be listed");
            }
          }
          const workspace = target.workspace;
          if (disposed || !files || !workspace || visited.has(workspace.key)) continue;
          visited.add(workspace.key);
          try {
            const root = await files.resolvePath({ path: workspace.path });
            const children = await files.readdir({ path: root });
            const directory = children.find((entry) => entry.name === "meeting-notes" && entry.type === "directory" && !entry.isSymbolicLink);
            const expected = `${root.replace(/\/$/u, "")}/meeting-notes`;
            const notes = directory && await files.resolvePath({ path: directory.path }) === expected
              ? await files.readdir({ path: expected })
              : [];
            const items: SpotlightProjectReport["tasks"] = [];
            for (const entry of notes) {
              if (entry.type !== "file" || entry.isSymbolicLink || !MEETING_NOTE_FILENAME_PATTERN.test(entry.name)) continue;
              const id = await computeMeetingNoteSpotlightId(workspace.key, entry.name);
              items.push(metadata(id, entry.name.slice(0, -3)));
              if (items.length >= SPOTLIGHT_MAX_TASKS_PER_PROJECT) break;
            }
            meetingNotes.push({ workspaceKey: workspace.key, projectName: target.name, tasks: items });
          } catch {
            logger.warn("[spotlight] local meeting note metadata could not be listed");
          }
        }
        if (!disposed) platform.reportSpotlightTasks?.({
          projects: [],
          content: { artifacts: generalArtifacts, meetingNotes },
        });
      })();
    }, REPORT_DELAY_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [artifacts, files, groups, platform]);

  return null;
}
