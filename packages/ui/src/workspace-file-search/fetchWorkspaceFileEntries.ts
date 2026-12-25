import type { IFileService } from "@orvlet/services";
import { WORKSPACE_FILE_ENTRIES_CHUNK_SIZE } from "@orvlet/shared/workspaceFileEntriesCodec";

/**
 * Splits the fetched workspace file index payload string into chunks.
 * A single RPC returning the large payload (65MB) in the renderer takes 4.6-6.3s to process on the receiving end and blocks the main thread.
 * Processing in chunks (~4MB each) and yielding between them via setTimeout(0) keeps each chunk small (~50ms),
 * so events can always be processed. Total time is unchanged, but the UI never freezes.
 */
export async function fetchWorkspaceFileEntriesPacked(
  fileService: Pick<IFileService, "listWorkspaceFilesLength" | "listWorkspaceFilesRange">,
  rootPath: string,
  includeIgnored = false,
): Promise<string> {
  const totalLength = await fileService.listWorkspaceFilesLength({ rootPath, includeIgnored });
  let packed = "";
  for (let offset = 0; offset < totalLength; offset += WORKSPACE_FILE_ENTRIES_CHUNK_SIZE) {
    const chunk = await fileService.listWorkspaceFilesRange({
      rootPath,
      offset,
      length: WORKSPACE_FILE_ENTRIES_CHUNK_SIZE,
      includeIgnored,
    });
    packed += chunk;
    // Yields between chunks: processes the next chunk after the first paint/render task.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return packed;
}
