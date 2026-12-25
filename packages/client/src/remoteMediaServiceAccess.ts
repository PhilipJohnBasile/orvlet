// Proxies of the Local Host media services (specs/media-creation-jobs.md, specs/media-finishing.md,
// specs/video-creation.md), kept beside remoteServiceAccess.ts so that file stays within max-lines.
import { ProxyChannel, type IChannelClient } from "@orvlet/rpc";
import {
  IMediaCreationService,
  IMediaFinishingService,
  IMediaPreviewService,
  IVideoProjectService,
  IVideoStoryboardService,
} from "@orvlet/services";

export interface RemoteMediaServices {
  readonly mediaPreviewService: IMediaPreviewService;
  readonly mediaCreationService: IMediaCreationService;
  readonly mediaFinishingService: IMediaFinishingService;
  readonly videoProjectService: IVideoProjectService;
  readonly videoStoryboardService: IVideoStoryboardService;
}

export function createRemoteMediaServices(channelClient: IChannelClient): RemoteMediaServices {
  return {
    // When the host registers the media-preview channel but the renderer proxy is missing, PreviewPane
    // silently falls back to an 8 MiB file.readMediaPreview, and large MP4 files fail to open.
    mediaPreviewService: ProxyChannel.toService<IMediaPreviewService>(channelClient.getChannel(IMediaPreviewService.channelName)),
    mediaCreationService: ProxyChannel.toService<IMediaCreationService>(channelClient.getChannel(IMediaCreationService.channelName)),
    mediaFinishingService: ProxyChannel.toService<IMediaFinishingService>(channelClient.getChannel(IMediaFinishingService.channelName)),
    videoProjectService: ProxyChannel.toService<IVideoProjectService>(channelClient.getChannel(IVideoProjectService.channelName)),
    videoStoryboardService: ProxyChannel.toService<IVideoStoryboardService>(channelClient.getChannel(IVideoStoryboardService.channelName)),
  };
}
