// A2UI media and consented remote images (specs/a2ui-surfaces.md, "Media and consented remote images").
// The network is replaced by a throwing fetch and the DOM never loads images; project media is read
// through the real file service. Run with: cd packages/ui && pnpm exec tsx --test test/a2uiMediaSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { A2UI_BASIC_CATALOG_ID } from "@orvlet/shared/a2ui";
import { createFileService } from "../../services/src/file/fileService.js";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { allowA2uiImageHost, readA2uiImageHosts } from "../src/a2ui/a2uiMediaConsent.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
};
const surface = (components: unknown[]) => [
  { version: "v0.9", createSurface: { surfaceId: "m", catalogId: A2UI_BASIC_CATALOG_ID } },
  { version: "v0.9", updateComponents: { surfaceId: "m", components: [{ id: "root", component: "Column", children: components.map((c) => (c as { id: string }).id) }, ...components] } },
];
const button = (container: HTMLElement, startsWith: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim().startsWith(startsWith));
  assert.ok(found, `button ${startsWith}`);
  return found as HTMLButtonElement;
};

const IMAGE = "https://images.example.com/shop.png?a=1";

test("remote images need a per-workspace host consent that is shown, revocable and persisted", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const source = JSON.stringify(
    surface([
      { id: "pic", component: "Image", url: IMAGE, description: "Shop" },
      { id: "ip", component: "Image", url: "https://10.0.0.5/x.png", description: "Lan" },
      { id: "plain", component: "Image", url: "http://images.example.com/x.png", description: "Plain" },
    ]),
  );
  const render = (workspaceKey: string | null, stateKey = "k") =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <A2uiSurfaceBlock source={source} sourceLabel="shop" stateKey={stateKey} scope={workspaceKey ? { workspaceKey, sessionId: "t", responseKey: "r" } : null} />
        </InteractiveAnswerStateProvider>,
      ),
    );
  try {
    testDom.window.localStorage.clear();
    await render("/work/a");
    let text = container.textContent!;
    assert.match(text, /Shop · Remote image not loaded \(images\.example\.com\)/u);
    assert.match(text, /Allow images from images\.example\.com in this workspace/u);
    assert.match(text, /can carry data from the conversation/u);
    assert.match(text, /Lan · Remote image not loaded \(10\.0\.0\.5\) · Images are not loaded from IP addresses/u);
    assert.match(text, /Plain · Remote image not loaded · Only https images can be loaded/u);
    assert.equal(container.querySelectorAll("img").length, 0, "no image element before consent");
    assert.equal([...container.querySelectorAll("button")].filter((b) => b.textContent!.startsWith("Allow images")).length, 1, "refused hosts have no allow button");

    await act(async () => button(container, "Allow images from images.example.com").click());
    const img = container.querySelector("img")!;
    assert.equal(img.getAttribute("src"), "https://images.example.com/shop.png?a=1");
    assert.equal(img.getAttribute("referrerpolicy"), "no-referrer");
    assert.equal(img.getAttribute("alt"), "Shop");
    assert.match(container.textContent!, /images\.example\.com.*Stop allowing images\.example\.com/su);
    assert.deepEqual(readA2uiImageHosts("/work/a"), ["images.example.com"]);
    assert.deepEqual(readA2uiImageHosts("/work/b"), [], "per workspace");

    await render(null, "k2");
    assert.equal(container.querySelectorAll("img").length, 0, "no workspace scope, no consent");
    assert.match(container.textContent!, /Open this in its conversation to allow images/u);
    await render("/work/b", "k3");
    assert.equal(container.querySelectorAll("img").length, 0, "another workspace has not allowed the host");
    await render("/work/a", "k4");
    assert.equal(container.querySelectorAll("img").length, 1, "the consent survives a remount");

    await act(async () => container.querySelector("img")!.dispatchEvent(new testDom.window.Event("error")));
    assert.match(container.textContent!, /Image unavailable \(images\.example\.com\)/u);
    await act(async () => button(container, "Stop allowing images.example.com").click());
    assert.equal(container.querySelectorAll("img").length, 0, "revoking brings the placeholder back at once");
    assert.match(container.textContent!, /Allow images from images\.example\.com/u);
    assert.deepEqual(readA2uiImageHosts("/work/a"), []);
    assert.equal(fetches.length, 0, "no network request");
  } finally {
    globalThis.fetch = originalFetch;
    testDom.window.localStorage.clear();
    await act(async () => root.unmount());
  }
});

test("video and audio play data: or project media with controls; remote and escaping media do not", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-a2ui-media-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  await mkdir(join(workspace, "media"), { recursive: true });
  await writeFile(join(workspace, "media", "clip.mp4"), Buffer.from("not really video"));
  await writeFile(join(base, "secret.mp3"), Buffer.from("secret"));
  await symlink(join(base, "secret.mp3"), join(workspace, "media", "escape.mp3"));
  const real = createFileService();
  t.after(() => real.disposeAll());
  const calls: Array<{ path: string; withinRoot?: string }> = [];
  const services = { fileService: { readMediaPreview: (p: { path: string; withinRoot?: string }) => (calls.push(p), real.readMediaPreview(p)) } } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const source = JSON.stringify(
    surface([
      { id: "v1", component: "Video", url: "data:video/mp4;base64,AAAA" },
      { id: "v2", component: "Video", url: "media/clip.mp4" },
      { id: "a1", component: "AudioPlayer", url: "data:audio/mpeg;base64,AAAA", description: "Jingle" },
      { id: "a2", component: "AudioPlayer", url: "media/escape.mp3" },
      { id: "v3", component: "Video", url: "https://example.com/clip.mp4" },
      { id: "a3", component: "AudioPlayer", url: "../secret.mp3" },
    ]),
  );
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <A2uiSurfaceBlock source={source} sourceLabel="media" stateKey="m" scope={{ workspaceKey: workspace, sessionId: "t", responseKey: "r", workspacePath: workspace }} />
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
    await settle();
    const videos = [...container.querySelectorAll("video")];
    const audios = [...container.querySelectorAll("audio")];
    assert.equal(videos.length, 2, "data: and project video");
    assert.ok(videos.every((video) => video.hasAttribute("controls") && !video.hasAttribute("autoplay")));
    assert.equal(videos[0]!.getAttribute("src"), "data:video/mp4;base64,AAAA");
    assert.match(videos[1]!.getAttribute("src")!, /^data:video\/mp4;base64,/u);
    assert.equal(audios.length, 1);
    assert.equal(audios[0]!.getAttribute("aria-label"), "Jingle");
    assert.ok(audios[0]!.hasAttribute("controls"));
    assert.ok(calls.length >= 2 && calls.every((call) => call.withinRoot === workspace), "project media is read confined to the project");
    const text = container.textContent!;
    assert.match(text, /Video is not shown in Orvlet \(Only embedded or project media can play; remote media is not loaded\.\)/u);
    assert.match(text, /This file is not in the project, is too large or cannot be read\./u, "a symlink escape is refused by the file service");
    assert.equal(fetches.length, 0, "no network request");
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

// Keep this last in the file: the restricted-profile hook keeps the last Host answer in module state.
test("a restricted profile blocks an already-consented remote image and offers no allow button", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const services = {
    systemService: {
      getRestrictedProfile: async () => ({
        state: {
          active: true,
          filePath: "/Users/test/.orvlet/restricted-profile.json",
          enabledInFile: true,
          requiredByAdministrator: false,
          userExceptionsAllowed: true,
          exceptions: [],
        },
        historyLength: 0,
        routes: [],
        notCovered: [],
        now: new Date(0).toISOString(),
      }),
    },
  } as unknown as IServiceAccessor;
  const source = JSON.stringify(surface([{ id: "pic", component: "Image", url: IMAGE, description: "Shop" }]));
  try {
    testDom.window.localStorage.clear();
    allowA2uiImageHost("/work/restricted", "images.example.com");
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <A2uiSurfaceBlock source={source} sourceLabel="shop" stateKey="r" scope={{ workspaceKey: "/work/restricted", sessionId: "t", responseKey: "r" }} />
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
    await settle();
    const text = container.textContent!;
    assert.match(text, /Shop · Remote image not loaded \(images\.example\.com\) · blocked by the restricted profile/u);
    assert.equal(container.querySelectorAll("img").length, 0, "consent does not override the restricted profile");
    assert.equal(
      [...container.querySelectorAll("button")].some((button) => button.textContent?.startsWith("Allow images")),
      false,
      "no allow button while the profile blocks the host",
    );
    assert.equal(fetches.length, 0, "no network request");
  } finally {
    globalThis.fetch = originalFetch;
    testDom.window.localStorage.clear();
    await act(async () => root.unmount());
  }
});
