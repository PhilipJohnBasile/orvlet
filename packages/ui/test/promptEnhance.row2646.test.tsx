// Row 2646 (specs/prompt-enhance-row2646.md): Enhance in the Images panel, the 3D panel and the video
// shot form shows the rewritten prompt for review and changes the field only on "Use".
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, PromptEnhanceRequest, PromptEnhanceResult } from "@orvlet/shared";
import type { IMediaCreationService, MediaRouteView } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ImagesTab } from "../src/settings/model-library/ImagesTab.js";
import { Scenes3dTab } from "../src/settings/model-library/Scenes3dTab.js";
import { MediaCreateTab } from "../src/settings/media/MediaCreateTab.js";
import { PromptEnhanceControl } from "../src/settings/model-library/PromptEnhanceControl.js";

const document = testDom.window.document;
if (!testDom.window.Element.prototype.scrollIntoView) testDom.window.Element.prototype.scrollIntoView = () => undefined;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function input(selector: string, value: string) {
  const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector); assert.ok(element, selector);
  const prototype = element.tagName === "TEXTAREA" ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
async function click(selector: string) {
  const button = document.querySelector<HTMLButtonElement>(selector); assert.ok(button, selector);
  await act(async () => button.click()); await flush();
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null;
const value = (selector: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value;

function platformWith(requests: PromptEnhanceRequest[], answer: (request: PromptEnhanceRequest) => PromptEnhanceResult, models = ["chat-a"]) {
  return {
    listEngineImages: async () => ({ ok: true, images: [] }),
    generateEngineImage: async () => ({ ok: false, message: "unused" }),
    engineScenes3d: async (request: { action: string }) =>
      request.action === "models" ? { ok: true, action: "models", models: ["chat-a"] } : { ok: true, action: "list", scenes: [] },
    enginePromptEnhance: async (request: PromptEnhanceRequest) => {
      requests.push(structuredClone(request));
      return request.action === "models" ? ({ ok: true, action: "models", models } as PromptEnhanceResult) : answer(request);
    },
  } as unknown as IPlatformService;
}

async function mount(t: test.TestContext, platform: IPlatformService, element: React.ReactElement) {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={platform}>{element}</PlatformProvider></OrvletIntlProvider>));
  await flush();
}

const ok = (request: PromptEnhanceRequest, extra: Record<string, unknown> = {}): PromptEnhanceResult =>
  request.action === "enhance"
    ? ({ ok: true, action: "enhance", kind: request.kind, model: request.model, original: request.prompt, enhanced: "A lighthouse at dusk, waves, warm light.", seconds: 1.2, ...extra } as PromptEnhanceResult)
    : { ok: false, message: "unexpected" };

test("Images panel: Enhance shows the rewrite for review; the field changes only on Use", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  await mount(t, platformWith(requests, (request) => ok(request)), <ImagesTab imageModel="orvlet/m" onOpenLibrary={() => {}} />);
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="images-enhance-button"]')!.disabled, true, "empty prompt: disabled");
  await input('[data-testid="images-prompt"]', "a lighthouse");
  await click('[data-testid="images-enhance-button"]');
  assert.deepEqual(requests.at(-1), { action: "enhance", kind: "image", model: "chat-a", prompt: "a lighthouse" });
  assert.match(text('[data-testid="images-enhance-text"]')!, /A lighthouse at dusk/u);
  assert.equal(value('[data-testid="images-prompt"]'), "a lighthouse", "not applied before the user chooses");
  await click('[data-testid="images-enhance-dismiss"]');
  assert.equal(document.querySelector('[data-testid="images-enhance-review"]'), null);
  assert.equal(value('[data-testid="images-prompt"]'), "a lighthouse");
  await click('[data-testid="images-enhance-button"]');
  await click('[data-testid="images-enhance-use"]');
  assert.equal(value('[data-testid="images-prompt"]'), "A lighthouse at dusk, waves, warm light.");
  assert.equal(document.querySelector('[data-testid="images-enhance-review"]'), null);
});

test("Images panel: scene layout option requests and lists the layout; an unreadable layout says so", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  let withLayout = true;
  await mount(
    t,
    platformWith(requests, (request) =>
      ok(request, withLayout
        ? { layout: [{ name: "lighthouse", x: 0.1, y: 0.2, width: 0.3, height: 0.7 }] }
        : { layoutIssue: "The model's scene layout could not be read, so no layout is shown." })),
    <ImagesTab imageModel="orvlet/m" onOpenLibrary={() => {}} />,
  );
  await input('[data-testid="images-prompt"]', "a lighthouse");
  await click('[data-testid="images-enhance-layout"]');
  await click('[data-testid="images-enhance-button"]');
  assert.equal((requests.at(-1) as { layout?: boolean }).layout, true);
  assert.match(text('[data-testid="images-enhance-layout-list"]')!, /lighthouse: x 0\.1, y 0\.2, width 0\.3, height 0\.7/u);
  assert.ok(document.querySelector('[data-testid="images-enhance-copy-layout"]'));
  withLayout = false;
  await click('[data-testid="images-enhance-button"]');
  assert.equal(document.querySelector('[data-testid="images-enhance-layout-list"]'), null);
  assert.match(text('[data-testid="images-enhance-layout-issue"]')!, /could not be read/u);
});

test("3D panel: Enhance sends kind 3d, offers no layout, and Use fills the 3D prompt", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  await mount(t, platformWith(requests, (request) => ok(request, { enhanced: "A red table with four legs and a blue ball on top." })), <Scenes3dTab />);
  await input('[data-testid="scenes3d-prompt"]', "table with ball");
  assert.equal(document.querySelector('[data-testid="scenes3d-enhance-layout"]'), null);
  await click('[data-testid="scenes3d-enhance-button"]');
  assert.deepEqual(requests.at(-1), { action: "enhance", kind: "3d", model: "chat-a", prompt: "table with ball" });
  await click('[data-testid="scenes3d-enhance-use"]');
  assert.equal(value('[data-testid="scenes3d-prompt"]'), "A red table with four legs and a blue ball on top.");
});

const videoRoute: MediaRouteView = {
  routeId: "local:command:ltx", kind: "local", provider: "LTX-Video (this Mac)", model: "Lightricks/LTX-Video-0.9.1", available: true,
  modalities: { video: { maxCount: 1, maxDurationSeconds: 30, acceptsInputAssets: false } },
};
const mediaService = {
  listRoutes: async () => [videoRoute],
  list: async () => [],
  submit: async () => ({ ok: false as const, code: "empty-prompt" as const, message: "Not used." }),
  get: async () => null,
  refresh: async () => null,
  cancel: async () => null,
  retry: async () => ({ ok: false as const, message: "Not used." }),
} as unknown as IMediaCreationService;
function VideoHarness() {
  const [prompt, setPrompt] = useState("a dog runs");
  return <PromptEnhanceControl kind="video" prompt={prompt} onUse={setPrompt} testId="video-enhance" />;
}

const videoForm = <MediaCreateTab service={mediaService} workspace={{ workspacePath: "/projects/film" }} />;
async function chooseVideoRoute() {
  await click('[data-testid="media-route-select"]');
  await flush();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => /LTX-Video/u.test(entry.textContent ?? ""));
  assert.ok(option, "the video route is listed");
  await act(async () => option.click());
  await flush();
  assert.ok(document.querySelector('[data-testid="media-prompt"]'), "the video prompt field is shown");
}

test("the video shot form: Enhance sends kind video; engine errors show and leave the field untouched", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  let fail = true;
  const platform = platformWith(requests, (request) => (fail ? { ok: false, message: "The Orvlet Engine answered 503." } : ok(request, { enhanced: "A dog sprints across a beach, tracking shot." })));
  await mount(t, platform, videoForm);
  await flush();
  await chooseVideoRoute();
  await input('[data-testid="media-prompt"]', "a dog runs");
  await click('[data-testid="media-enhance-button"]');
  assert.equal((requests.at(-1) as { kind?: string }).kind, "video");
  assert.match(text('[data-testid="media-enhance-error"]')!, /answered 503/u);
  assert.equal(value('[data-testid="media-prompt"]'), "a dog runs");
  fail = false;
  await click('[data-testid="media-enhance-button"]');
  assert.equal(document.querySelector('[data-testid="media-enhance-error"]'), null, "the earlier error is cleared");
  await click('[data-testid="media-enhance-use"]');
  assert.equal(value('[data-testid="media-prompt"]'), "A dog sprints across a beach, tracking shot.");
});

test("no local chat model: Enhance is disabled with a sentence in the video form", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  const platform = platformWith(requests, (request) => ok(request), []);
  await mount(t, platform, videoForm);
  await flush();
  await chooseVideoRoute();
  await input('[data-testid="media-prompt"]', "a dog runs");
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="media-enhance-button"]')!.disabled, true);
  assert.match(text('[data-testid="media-enhance-no-model"]')!, /Add a local chat model in the Library/u);
});

test("no local chat model: Enhance is disabled with a sentence; no desktop operation: nothing is shown", async (t) => {
  const requests: PromptEnhanceRequest[] = [];
  await mount(t, platformWith(requests, (request) => ok(request), []), <VideoHarness />);
  assert.equal(document.querySelector<HTMLButtonElement>('[data-testid="video-enhance-button"]')!.disabled, true);
  assert.match(text('[data-testid="video-enhance-no-model"]')!, /Add a local chat model in the Library/u);
});

test("hosts without the platform operation show no Enhance control", async (t) => {
  await mount(t, {} as IPlatformService, <VideoHarness />);
  assert.equal(document.querySelector('[data-testid="video-enhance"]'), null);
});
