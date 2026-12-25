import { EllipsisIcon, EyeIcon, FolderSearchIcon, Share2Icon } from "lucide-react";
import type { IPlatformService } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";
import { runNativeMediaFileAction } from "@/lib/mediaFileActions.js";

export function LocalFileActionsMenu({ path, platform, reveal = false, className }: {
  path: string;
  platform: Pick<IPlatformService, "openInFileManager" | "previewLocalFile" | "shareLocalFile"> | null;
  reveal?: boolean;
  className?: string;
}) {
  if (!platform) return null;
  const { previewLocalFile, shareLocalFile } = platform;
  if (!previewLocalFile && !shareLocalFile) {
    return reveal ? (
      <Button size="xs" variant="ghost" onClick={() => void platform.openInFileManager(path)}>
        <FolderSearchIcon className="size-3.5" /> Reveal in Finder
      </Button>
    ) : null;
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="icon-xs" aria-label="File actions" className={className}>
          <EllipsisIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {previewLocalFile ? (
          <DropdownMenuItem onSelect={() => void runNativeMediaFileAction(() => previewLocalFile(path), "Could not open Quick Look")}>
            <EyeIcon className="size-3.5" /> Quick Look
          </DropdownMenuItem>
        ) : null}
        {shareLocalFile ? (
          <DropdownMenuItem onSelect={() => void runNativeMediaFileAction(() => shareLocalFile(path), "Could not open the Share menu")}>
            <Share2Icon className="size-3.5" /> Share…
          </DropdownMenuItem>
        ) : null}
        {reveal ? (
          <DropdownMenuItem onSelect={() => void platform.openInFileManager(path)}>
            <FolderSearchIcon className="size-3.5" /> Reveal in Finder
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
