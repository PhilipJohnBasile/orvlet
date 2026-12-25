// MarkdownImage workspace confinement (specs/standalone-desktop.md, "Local Markdown images stay in
// the workspace"; specs/intelligent-answers.md, "Image boards with combined filters"). Answer images are read through the real file service with withinRoot set to
// the workspace, so absolute, ~ and symlinked escapes are refused while workspace images and user
// attachments (read through readAttachment, never the file route) still render.
// Run with: cd packages/ui && pnpm exec tsx --test test/markdownImageWorkspaceConfinement.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { encodeMarkdownArtifactImageSource } from "@orvlet/shared";
import { createFileService } from "../../services/src/file/fileService.js";
import { MarkdownImage, type MarkdownImageProps } from "../src/components/ai-elements/markdown-image.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

type MediaCall = { path: string; maxBytes?: number; withinRoot?: string };

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

test("Markdown images read local files only inside the workspace; symlink and home escapes show the unavailable placeholder", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-md-image-confine-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const home = join(base, "home");
  await mkdir(join(workspace, "images"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(workspace, "images", "knit.png"), PNG);
  await writeFile(join(home, "private.png"), PNG);
  // A link inside the workspace that points at the private file outside it.
  await symlink(join(home, "private.png"), join(workspace, "images", "escape.png"));

  const real = createFileService();
  t.after(() => real.disposeAll());
  const calls: MediaCall[] = [];
  const fileService = {
    readMediaPreview: (params: MediaCall) => {
      calls.push(params);
      return real.readMediaPreview(params);
    },
  };
  const attachmentReads: string[] = [];
  const readAttachment: NonNullable<MarkdownImageProps["readAttachment"]> = async ({ ref }) => {
    attachmentReads.push(ref);
    return { bytes: new Uint8Array(PNG), mediaType: "image/png" };
  };
  const services = { fileService } as unknown as IServiceAccessor;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:attachment";
  URL.revokeObjectURL = () => undefined;
  t.after(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  const cases: Array<{ src: string; workspacePath?: string; confineToWorkspace?: boolean; id: string }> = [
    { id: "relative", src: "images/knit.png", workspacePath: workspace },
    { id: "absolute-inside", src: join(workspace, "images", "knit.png"), workspacePath: workspace },
    { id: "absolute-outside", src: join(home, "private.png"), workspacePath: workspace },
    { id: "home", src: "~/private.png", workspacePath: workspace },
    { id: "symlink-escape", src: "images/escape.png", workspacePath: workspace },
    { id: "no-workspace", src: join(home, "private.png") },
    { id: "attachment", src: encodeMarkdownArtifactImageSource("orvlet-artifact://session-a/v1/photo.png"), workspacePath: workspace },
    { id: "opened-file", src: join(home, "private.png"), workspacePath: workspace, confineToWorkspace: false },
  ];

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            {cases.map((entry) => (
              <div key={entry.id} data-case={entry.id}>
                <MarkdownImage
                  alt={entry.id}
                  src={entry.src}
                  sessionId="session-a"
                  readAttachment={readAttachment}
                  workspaceHomePath={home}
                  {...(entry.workspacePath ? { workspacePath: entry.workspacePath } : {})}
                  {...(entry.confineToWorkspace === undefined ? {} : { confineToWorkspace: entry.confineToWorkspace })}
                />
              </div>
            ))}
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await settle();

    const shown = (id: string) => container.querySelector(`[data-case="${id}"] img[data-markdown-image]`)?.getAttribute("src") ?? null;
    const refused = (id: string) => container.querySelector(`[data-case="${id}"] [data-markdown-local-image="error"]`) !== null;
    const pngDataUrl = `data:image/png;base64,${PNG.toString("base64")}`;

    assert.equal(shown("relative"), pngDataUrl, "a workspace image still renders");
    assert.equal(shown("absolute-inside"), pngDataUrl, "an absolute path inside the workspace still renders");
    for (const id of ["absolute-outside", "home", "symlink-escape", "no-workspace"]) {
      assert.equal(shown(id), null, `${id} shows no image`);
      assert.ok(refused(id), `${id} shows the unavailable placeholder`);
    }
    assert.equal(shown("attachment"), "blob:attachment", "an attached image still renders through readAttachment");
    assert.deepEqual(attachmentReads, ["orvlet-artifact://session-a/v1/photo.png"]);
    assert.equal(shown("opened-file"), pngDataUrl, "a file the user opened may show images next to it");

    // Every confined read names the workspace root; the home path is resolved before the check.
    const byPath = new Map(calls.map((call) => [call.path, call]));
    assert.equal(byPath.get(join(workspace, "images", "knit.png"))?.withinRoot, workspace);
    assert.equal(byPath.get(join(workspace, "images", "escape.png"))?.withinRoot, workspace);
    const homeReads = calls.filter((call) => call.path === join(home, "private.png"));
    assert.deepEqual(
      homeReads.map((call) => call.withinRoot ?? null).sort(),
      [null, workspace, workspace].sort(),
      "the outside path is read only with withinRoot (refused) or by the opened-file preview",
    );
    // Without a workspace nothing local is read at all.
    assert.equal(calls.length, 6, "no read for the case without a workspace or for the attachment");
  } finally {
    await act(async () => root.unmount());
  }
});
