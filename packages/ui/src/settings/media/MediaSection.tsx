/**
 * Settings → Media (specs/media-creation-jobs.md, "Settings → Media"): media creation jobs,
 * finishing and video projects of the active project, each owned by the Local Host that owns the
 * project and reached through its services.
 */
import { useMemo, useState } from "react";
import type { MediaWorkspaceRef } from "@orvlet/shared";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { MotionGenerationSettingsGroup } from "@/settings/MotionGenerationSettingsGroup.js";
import { MediaCreateTab } from "./MediaCreateTab.js";
import { MediaFinishTab } from "./MediaFinishTab.js";
import { MediaStoryboardTab } from "./MediaStoryboardTab.js";
import { MediaTranscribeTab } from "./MediaTranscribeTab.js";
import { MediaVideoTab } from "./MediaVideoTab.js";

type MediaTab = "create" | "storyboard" | "transcribe" | "finish" | "video";

export function MediaSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  remoteSessionId,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
  remoteSessionId?: string | null;
}) {
  const workspace = useMemo<MediaWorkspaceRef | null>(
    () =>
      workspacePath && workspacePurpose !== "conversation"
        ? { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) }
        : null,
    [workspaceIdentity, workspacePath, workspacePurpose],
  );
  const services = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const [tab, setTab] = useState<MediaTab>("create");

  if (!workspace) {
    return (
      <SettingsNoProjectNotice testId="media-no-project">
        Media jobs, finished files and video projects belong to a project. Open a project folder to use them.
      </SettingsNoProjectNotice>
    );
  }
  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as MediaTab)} className="gap-4" data-testid="media-section">
      <TabsList aria-label="Media">
        <TabsTrigger value="create" data-testid="media-tab-create">Create</TabsTrigger>
        <TabsTrigger value="storyboard" data-testid="media-tab-storyboard">Storyboard</TabsTrigger>
        <TabsTrigger value="transcribe" data-testid="media-tab-transcribe">Transcribe</TabsTrigger>
        <TabsTrigger value="finish" data-testid="media-tab-finish">Finish</TabsTrigger>
        <TabsTrigger value="video" data-testid="media-tab-video">Video projects</TabsTrigger>
      </TabsList>
      <TabsContent value="create">
        {services.mediaCreationService ? (
          <MediaCreateTab service={services.mediaCreationService} workspace={workspace} />
        ) : (
          <SettingsNoProjectNotice showOpenAction={false}>Media creation is not available on this host.</SettingsNoProjectNotice>
        )}
        {/* specs/motion-generation-row1454.md */}
        <MotionGenerationSettingsGroup />
      </TabsContent>
      <TabsContent value="storyboard">
        {services.videoStoryboardService ? (
          <MediaStoryboardTab service={services.videoStoryboardService} workspace={workspace} />
        ) : (
          <SettingsNoProjectNotice showOpenAction={false}>Video storyboards are not available on this host.</SettingsNoProjectNotice>
        )}
      </TabsContent>
      <TabsContent value="transcribe">
        {services.mediaCreationService ? (
          <MediaTranscribeTab service={services.mediaCreationService} workspace={workspace} />
        ) : (
          <SettingsNoProjectNotice showOpenAction={false}>Transcription is not available on this host.</SettingsNoProjectNotice>
        )}
      </TabsContent>
      <TabsContent value="finish">
        {services.mediaFinishingService ? (
          <MediaFinishTab service={services.mediaFinishingService} workspace={workspace} />
        ) : (
          <SettingsNoProjectNotice showOpenAction={false}>Finishing is not available on this host.</SettingsNoProjectNotice>
        )}
      </TabsContent>
      <TabsContent value="video">
        {services.videoProjectService ? (
          <MediaVideoTab service={services.videoProjectService} workspace={workspace} />
        ) : (
          <SettingsNoProjectNotice showOpenAction={false}>Video projects are not available on this host.</SettingsNoProjectNotice>
        )}
      </TabsContent>
    </Tabs>
  );
}
