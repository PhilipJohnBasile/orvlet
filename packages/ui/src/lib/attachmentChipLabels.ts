/**
 * Layout and labels for attachment chips in the composer and in sent messages
 * (specs/conversation-actions.md, "Attachment chip labels").
 */

interface MediaAttachmentShape {
  mimeType: string;
  objectUrl?: string;
}

/** The chip's type line: the file extension, or the MIME subtype when the name has none. */
export function attachmentTypeLabel(filename: string, mimeType: string): string {
  const leaf = filename.split(/[\\/]/u).at(-1) ?? filename;
  const dotIndex = leaf.lastIndexOf(".");
  if (dotIndex > 0 && dotIndex < leaf.length - 1) {
    return leaf.slice(dotIndex + 1).toUpperCase();
  }
  return (mimeType.split("/").at(-1) ?? mimeType).toUpperCase();
}

/**
 * A composer image or video is a thumbnail tile only while the composer holds its bytes (an object
 * URL). One attached by path (file picker, Add to chat, opened from Finder, restored with a draft)
 * has nothing to show, so it gets a labeled chip with its file name and type instead of an unnamed
 * icon square.
 */
export function composerAttachmentShowsThumbnail(attachment: MediaAttachmentShape): boolean {
  const isMedia =
    attachment.mimeType.startsWith("image/") || attachment.mimeType.startsWith("video/");
  return isMedia && Boolean(attachment.objectUrl);
}

/** Tooltip of a sent image or video tile: its file name, then why it cannot be previewed. */
export function sentMediaTileTitle(fileName: string, unavailableLabel?: string): string {
  return unavailableLabel ? `${fileName} — ${unavailableLabel}` : fileName;
}
