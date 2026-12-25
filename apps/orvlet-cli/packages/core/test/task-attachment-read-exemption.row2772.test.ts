// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/task-attachment-read-exemption.row2772.test.ts
// Row 2772: a pasted or attached image is saved under the task's own folder in the data area and the
// Read tool opens exactly that folder without an "outside this project" ask; every other outside
// path (another task's attachments, a sibling folder, a link out of the folder, any write) still asks.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { createNodeToolArtifactStore } from "../../adapters/src/storage/index.ts";
import { withTaskAttachmentExemption } from "../src/runtime/helpers/task-scratch.ts";
import { resolveExternalDirectoryTargets } from "../src/tool/executor/external-directory-permission.ts";

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function saveAttachment(store: ReturnType<typeof createNodeToolArtifactStore>, sessionId: string): Promise<string> {
  const artifact = await store.writeToolResultArtifact({
    content: PNG_DATA_URL,
    contentType: "text/plain",
    retention: "session",
    sessionId: sessionId as never,
    toolCallId: "attachment-1",
    toolName: "attachment:image/png",
  } as never);
  const result = await store.ensureMediaAttachmentPath!({ uri: artifact.uri, mediaType: "image/png" });
  assert.equal(result.status, "ready");
  return (result as { path: string }).path;
}

test("only this task's saved attachment folder is readable without an ask", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-attach-2772-")));
  try {
    const project = join(base, "project");
    const storage = join(base, "data", "cli");
    await mkdir(project, { recursive: true });
    const store = createNodeToolArtifactStore({
      rootDir: join(storage, "artifacts"),
      imageCacheRootDir: join(storage, "image-cache"),
      pdfCacheRootDir: join(storage, "pdf-cache"),
      videoCacheRootDir: join(storage, "video-cache"),
    });
    const mine = await saveAttachment(store, "task-mine");
    const other = await saveAttachment(store, "task-other");
    assert.ok(mine.startsWith(join(storage, "image-cache", "task-mine")), "saved as a real file under the task's folder");
    assert.ok(!mine.startsWith(project), "not in the user's project");

    const secret = join(base, "secret.txt");
    await writeFile(secret, "no");
    const link = join(storage, "image-cache", "task-mine", "escape.png");
    await symlink(secret, link);
    const dirLink = join(storage, "image-cache", "task-mine", "dir-escape");
    await symlink(base, dirLink);

    const deps = {
      fileSystemPort: new NodeFileSystemAdapter(),
      getWorkingDirectory: () => project,
      getWorkspaceRoot: () => project,
      getMemoryRoot: () => undefined,
      externalDirectoryExemptions: withTaskAttachmentExemption({ readWrite: [], readOnly: [] }, () =>
        store.mediaAttachmentDirectories!("task-mine"),
      ),
    };
    // The exact saved path: no ask.
    assert.equal(await resolveExternalDirectoryTargets(deps, "Read", { file_path: mine }), undefined);
    // Another task's attachment, a sibling file, and the shared cache root still ask.
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: other }));
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: secret }));
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: join(storage, "artifacts", "x") }));
    // A link inside the folder that points out of it still asks (file link and folder link).
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: link }));
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: join(dirLink, "secret.txt") }));
    // `..` out of the folder still asks.
    assert.ok(await resolveExternalDirectoryTargets(deps, "Read", { file_path: join(mine, "..", "..", "task-other", "x.png") }));
    // The allowance is read-only: writing into the folder asks.
    assert.ok(await resolveExternalDirectoryTargets(deps, "Write", { file_path: join(mine, "..", "new.png"), content: "x" }));
    assert.ok(await resolveExternalDirectoryTargets(deps, "Write", { file_path: mine, content: "x" }));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a store without the method adds no exemption", () => {
  const exemptions = withTaskAttachmentExemption({ readWrite: ["/a"], readOnly: ["/b"] }, () => []);
  assert.deepEqual([...exemptions.readOnly], ["/b"]);
  assert.deepEqual([...exemptions.readWrite], ["/a"]);
});
