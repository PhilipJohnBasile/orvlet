// Opened-Markdown-file preview images (specs/standalone-desktop.md, "Renderer security"): a file
// the user opened in the preview pane shows remote images by default and resolves local relative
// images from its own folder, while conversation Markdown keeps click-to-load and stays
// workspace-confined through fileService.readMediaPreview. The restricted profile still blocks.
// Run with: cd packages/ui && pnpm exec tsx --test test/markdownPreviewImages.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { createFileService } from "../../services/src/file/fileService.js";
import { MarkdownImage } from "../src/components/ai-elements/markdown-image.js";
import { resetRemoteMarkdownImageApprovals } from "../src/components/ai-elements/remote-markdown-image-approvals.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { resolveMarkdownFileLink } from "../src/lib/markdownFileLink.js";

const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const png = (tag: string) => Buffer.concat([PNG_HEADER, Buffer.from(tag, "utf8")]);
const REMOTE = "https://images.example.test/pic.png";

type MediaCall = { path: string; maxBytes?: number; withinRoot?: string };

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

test("the shared resolver uses the opened file's directory only when a base directory is given", () => {
  const workspace = "/work/project";
  const docs = "/work/project/docs";
  const opened = (href: string) =>
    resolveMarkdownFileLink(workspace, href, { baseDirectoryPath: docs })?.path ?? null;
  assert.equal(opened("images/sub.png"), "/work/project/docs/images/sub.png");
  assert.equal(opened("./images/sub.png"), "/work/project/docs/images/sub.png");
  assert.equal(opened("local.png"), "/work/project/docs/local.png");
  assert.equal(opened("../shared/parent.png"), "/work/project/shared/parent.png");
  // rehype-harden's root-relative form of `./images/sub.png` also names the file next to the opened one.
  assert.equal(opened("/images/sub.png"), "/work/project/docs/images/sub.png");
  assert.equal(opened("/Users/me/abs.png"), "/Users/me/abs.png");
  assert.equal(opened("https://images.example.test/a.png"), null);
  // Conversation (no base directory) keeps workspace-root resolution and rejects parent escapes.
  const conversation = (href: string) => resolveMarkdownFileLink(workspace, href)?.path ?? null;
  assert.equal(conversation("images/sub.png"), "/work/project/images/sub.png");
  assert.equal(conversation("../shared/parent.png"), null);
  assert.equal(conversation("local.png"), null);
});

test("preview images load remote by default and resolve local files from the source folder; conversation images stay blocked and confined", async (t) => {
  resetRemoteMarkdownImageApprovals();
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-md-preview-images-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const docs = join(workspace, "docs");
  const outside = join(base, "private");
  await mkdir(join(docs, "images"), { recursive: true });
  await mkdir(join(workspace, "shared"), { recursive: true });
  await mkdir(join(workspace, "images"), { recursive: true });
  await mkdir(outside, { recursive: true });
  const subPng = png("subfolder");
  const localPng = png("bare-local");
  const parentPng = png("parent");
  const knitPng = png("workspace-root");
  await writeFile(join(docs, "images", "sub.png"), subPng);
  await writeFile(join(docs, "local.png"), localPng);
  await writeFile(join(workspace, "shared", "parent.png"), parentPng);
  await writeFile(join(workspace, "images", "knit.png"), knitPng);
  await writeFile(join(outside, "secret.png"), png("secret"));

  const real = createFileService();
  t.after(() => real.disposeAll());
  const calls: MediaCall[] = [];
  const services = {
    fileService: {
      readMediaPreview: (params: MediaCall) => {
        calls.push(params);
        return real.readMediaPreview(params);
      },
    },
  } as unknown as IServiceAccessor;

  const preview = {
    confineToWorkspace: false,
    loadRemoteImagesByDefault: true,
    sourceDirectoryPath: docs,
  } as const;
  const cases: Array<{ id: string; node: React.ReactNode }> = [
    {
      id: "preview-remote",
      node: (
        <MarkdownImage
          alt="p"
          src={REMOTE}
          sessionId="session-a"
          workspacePath={workspace}
          {...preview}
        />
      ),
    },
    {
      id: "preview-subfolder",
      node: (
        <MarkdownImage
          alt="p"
          src="images/sub.png"
          sessionId="session-a"
          workspacePath={workspace}
          {...preview}
        />
      ),
    },
    {
      id: "preview-bare",
      node: (
        <MarkdownImage
          alt="p"
          src="local.png"
          sessionId="session-a"
          workspacePath={workspace}
          {...preview}
        />
      ),
    },
    {
      id: "preview-parent",
      node: (
        <MarkdownImage
          alt="p"
          src="../shared/parent.png"
          sessionId="session-a"
          workspacePath={workspace}
          {...preview}
        />
      ),
    },
    {
      id: "conv-remote",
      node: <MarkdownImage alt="c" src={REMOTE} sessionId="session-a" workspacePath={workspace} />,
    },
    {
      id: "conv-inside",
      node: (
        <MarkdownImage
          alt="c"
          src="images/knit.png"
          sessionId="session-a"
          workspacePath={workspace}
        />
      ),
    },
    {
      id: "conv-subfolder-src",
      node: (
        <MarkdownImage
          alt="c"
          src="images/sub.png"
          sessionId="session-a"
          workspacePath={workspace}
        />
      ),
    },
    {
      id: "conv-traversal",
      node: (
        <MarkdownImage
          alt="c"
          src={join(workspace, "..", "private", "secret.png")}
          sessionId="session-a"
          workspacePath={workspace}
        />
      ),
    },
    {
      id: "conv-parent-relative",
      node: (
        <MarkdownImage
          alt="c"
          src="../private/secret.png"
          sessionId="session-a"
          workspacePath={workspace}
        />
      ),
    },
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
                {entry.node}
              </div>
            ))}
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await settle();

    const shown = (id: string) =>
      container
        .querySelector(`[data-case="${id}"] img[data-markdown-image]`)
        ?.getAttribute("src") ?? null;
    const refused = (id: string) =>
      container.querySelector(`[data-case="${id}"] [data-markdown-local-image="error"]`) !== null;
    const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;

    // Preview surface: remote loads by default (no placeholder, no approval), with no-referrer.
    assert.equal(shown("preview-remote"), REMOTE, "preview remote image renders by default");
    assert.equal(
      container.querySelector(
        `[data-case="preview-remote"] [data-markdown-remote-image="blocked"]`,
      ),
      null,
      "preview remote image shows no click-to-load placeholder",
    );
    assert.equal(
      container
        .querySelector(`[data-case="preview-remote"] img[data-markdown-image]`)
        ?.getAttribute("referrerpolicy"),
      "no-referrer",
    );
    // Preview surface: local relatives resolve from docs/, not the workspace root.
    assert.equal(
      shown("preview-subfolder"),
      dataUrl(subPng),
      "subfolder image resolves from the source folder",
    );
    assert.equal(
      shown("preview-bare"),
      dataUrl(localPng),
      "bare file name resolves from the source folder",
    );
    assert.equal(
      shown("preview-parent"),
      dataUrl(parentPng),
      "../ resolves from the source folder",
    );

    // Conversation surface: remote stays click-to-load; the preview default creates no approval.
    assert.equal(
      shown("conv-remote"),
      null,
      "conversation remote image renders no img before approval",
    );
    assert.ok(
      container.querySelector(`[data-case="conv-remote"] [data-markdown-remote-image="blocked"]`),
      "conversation remote image shows the click-to-load placeholder",
    );
    // Conversation surface: workspace images load; escapes and wrong-base relatives do not.
    assert.equal(
      shown("conv-inside"),
      dataUrl(knitPng),
      "a workspace image still renders in a conversation",
    );
    for (const id of ["conv-subfolder-src", "conv-traversal", "conv-parent-relative"]) {
      assert.equal(shown(id), null, `${id} shows no image`);
      assert.ok(refused(id), `${id} shows the unavailable placeholder`);
    }

    // Every preview local read is unconfined and based on docs/; every conversation read names
    // the workspace root. No read ever returns the outside secret to a conversation case.
    const byPath = new Map(calls.map((call) => [call.path, call]));
    assert.equal(byPath.get(join(docs, "images", "sub.png"))?.withinRoot, undefined);
    assert.equal(byPath.get(join(docs, "local.png"))?.withinRoot, undefined);
    assert.equal(byPath.get(join(workspace, "shared", "parent.png"))?.withinRoot, undefined);
    assert.equal(byPath.get(join(workspace, "images", "knit.png"))?.withinRoot, workspace);
    assert.equal(byPath.get(join(workspace, "images", "sub.png"))?.withinRoot, workspace);
    assert.ok(
      calls
        .filter((call) => call.path === join(outside, "secret.png"))
        .every((call) => call.withinRoot === workspace),
      "the outside file is only ever requested as a confined (refused) conversation read",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("a failed preview remote image degrades to its alt text without breaking the document", async () => {
  resetRemoteMarkdownImageApprovals();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <div data-case="preview-broken">
            <p>before</p>
            <MarkdownImage
              alt="architecture diagram"
              src={REMOTE}
              sessionId="session-a"
              workspacePath="/work/project"
              confineToWorkspace={false}
              loadRemoteImagesByDefault
              sourceDirectoryPath="/work/project/docs"
            />
            <p>after</p>
          </div>
        </OrvletIntlProvider>,
      ),
    );
    await settle();
    const img = container.querySelector(`[data-case="preview-broken"] img[data-markdown-image]`);
    assert.ok(img, "preview remote image renders before the failure");
    await act(async () => {
      img.dispatchEvent(new testDom.window.Event("error", { bubbles: true }));
    });
    await settle();
    const failed = container.querySelector(
      `[data-case="preview-broken"] [data-markdown-image-state="error"]`,
    );
    assert.ok(failed, "the failed image shows the unavailable placeholder");
    assert.match(failed.textContent ?? "", /architecture diagram/, "the placeholder keeps the alt text");
    assert.match(
      container.querySelector(`[data-case="preview-broken"]`)?.textContent ?? "",
      /before.*after/s,
      "surrounding document text stays mounted",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

// Kept last in this file: the restricted-profile hook caches the loaded view for the window.
test("the restricted profile still blocks a preview remote image, with no load action", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-md-preview-restricted-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const real = createFileService();
  t.after(() => real.disposeAll());
  const restrictedView = {
    state: {
      active: true,
      filePath: join(base, "restricted-profile.json"),
      enabledInFile: true,
      requiredByAdministrator: false,
      userExceptionsAllowed: true,
      exceptions: [],
    },
    historyLength: 0,
    routes: [],
    notCovered: [],
    now: new Date().toISOString(),
  };
  const services = {
    fileService: real,
    systemService: { getRestrictedProfile: async () => restrictedView },
  } as unknown as IServiceAccessor;

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <div data-case="preview-restricted">
              <MarkdownImage
                alt="p"
                src={REMOTE}
                sessionId="session-a"
                workspacePath={base}
                confineToWorkspace={false}
                loadRemoteImagesByDefault
                sourceDirectoryPath={base}
              />
            </div>
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await settle();
    assert.ok(
      container.querySelector(
        `[data-case="preview-restricted"] [data-markdown-remote-image="restricted"]`,
      ),
      "restricted preview image shows the restricted-profile placeholder",
    );
    assert.equal(
      container.querySelector(`[data-case="preview-restricted"] img[data-markdown-image]`),
      null,
    );
    assert.equal(
      container.querySelector(`[data-case="preview-restricted"] [data-markdown-remote-image-load]`),
      null,
    );
  } finally {
    await act(async () => root.unmount());
  }
});
