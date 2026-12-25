// Adds the local support bundle operations (specs/support-bundle-row-1022.md) to the desktop
// platform; each call goes to the preload bridge, which validates Main's reply.
import type { IPlatformService } from "@orvlet/shared";

export function withDesktopSupportBundle(platform: IPlatformService): IPlatformService {
  return {
    ...platform,
    pickSupportBundleFiles: () => window.orvlet.pickSupportBundleFiles(),
    previewSupportBundle: (request) => window.orvlet.previewSupportBundle(request),
    saveSupportBundle: (request) => window.orvlet.saveSupportBundle(request),
    exportTriageSupportBundle: () => window.orvlet.exportTriageSupportBundle(),
    openSupportBundle: () => window.orvlet.openSupportBundle(),
    saveSupportBundleDraft: (request) => window.orvlet.saveSupportBundleDraft(request),
  };
}
