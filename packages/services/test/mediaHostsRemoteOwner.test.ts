// A remote workspace's own Host (`desktop-attached-remote`) answers media requests for its remote
// identities; the window's local Host refuses them (specs/media-creation-jobs.md,
// specs/media-finishing.md, specs/video-creation.md).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMediaCreationHost } from "../src/media-creation/mediaCreationHost.js";
import { createFinishingHost } from "../src/media-finishing/finishingHost.js";
import { createVideoProjectHost } from "../src/video-projects/videoProjectHost.js";

test("media hosts accept remote identities only on the Host that owns them", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "media-remote-owner-")));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const workspace = { workspacePath: project, workspaceIdentity: `remote:ssh:box:22:me:${project}` };
  const program = () => null;
  try {
    for (const ownsRemoteWorkspaces of [false, true]) {
      const creation = createMediaCreationHost({ rootDir: () => join(root, `jobs-${ownsRemoteWorkspaces}`), ownsRemoteWorkspaces });
      const finishing = createFinishingHost({ routesFile: () => join(root, "no-routes.json"), ownsRemoteWorkspaces });
      const video = createVideoProjectHost({ routesFile: () => join(root, "no-routes.json"), program, ownsRemoteWorkspaces });
      if (!ownsRemoteWorkspaces) {
        await assert.rejects(creation.list({ workspace }), /remote host/);
        await assert.rejects(finishing.listRoutes({ workspace }), /remote host/);
        await assert.rejects(video.show({ workspace, projectDir: "video" }), /remote host/);
      } else {
        assert.deepEqual(await creation.list({ workspace }), []);
        assert.ok(Array.isArray(await finishing.listRoutes({ workspace })));
        // Admitted; the (absent) CLI is reported, not a remote refusal.
        const shown = await video.show({ workspace, projectDir: "video" });
        assert.equal(shown.ok, false);
        assert.doesNotMatch(shown.ok ? "" : shown.message, /remote host/);
      }
      creation.disposeAll();
      finishing.disposeAll();
      video.disposeAll();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
