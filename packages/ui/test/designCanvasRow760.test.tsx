// Row 760 (specs/design-canvas.md): the mounted design canvas creates a prototype and a slide deck,
// shows the prototype at device sizes and the deck as readable 16:9 slides, presents the deck with
// keys that never reach the task view (and leaves a key the window's real app shortcuts took, such
// as Shift+Escape, to them), lets Space press a focused presentation button, keeps focus inside the
// presentation, presents a popped-out canvas in the window that shows it, hides starter buttons in
// a read-only task window, and the side pane's "Design canvas" entry opens the canvas only for its
// exact workspace (mounted side pane: designCanvasSidePaneEntryRow760.test.tsx).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designCanvasRow760.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import type { IArtifactService, IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, OpenTaskWindowRequest } from "@orvlet/shared";
import {
  DESIGN_PROTOTYPE_TEMPLATE,
  DESIGN_SLIDE_SIZE,
  DESIGN_SLIDES_TEMPLATE,
} from "@orvlet/shared/design-canvas";
import {
  DESIGN_PRESENTATION_CONTROLS_HEIGHT,
  DESIGN_SLIDE_CONTENT_SCALE,
  DESIGN_SLIDE_PAGE,
  designCanvasOpenerServes,
  designGuestZoomFactor,
  presentationKey,
  presentationKeyForEvent,
  presentationSlideScale,
} from "../src/design-canvas/designCanvasModel.js";
import { shouldIgnoreEscapeForStopGeneration } from "../src/v4/composer/escapeStop.js";
import type { OpenArtifactRequest } from "../src/artifacts/artifactSidePaneTab.js";

Object.assign(globalThis, { React });
// Match the bundler's static asset imports; this supplies no renderer or native behavior.
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const role = process.env.ORVLET_ROW760_CANVAS_ROLE;

const settle = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
async function waitFor(read: () => boolean, label: string) {
  for (let i = 0; i < 250; i++) {
    if (read()) return;
    await settle();
  }
  assert.fail(`Timed out: ${label}`);
}
function key(target: EventTarget, init: KeyboardEventInit) {
  const event = new testDom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

async function mountCanvas(options: { leased: boolean }) {
  const { createArtifactStore } = await import("../../services/src/artifacts/artifactStore.js");
  const { withDesignDocuments } = await import("../../services/src/artifacts/designDocuments.js");
  const { createFileService } = await import("../../services/src/file/fileService.js");
  const { ArtifactMountStore } = await import("../../desktop/src/main/artifacts/artifactMountStore.js");
  const { ProxyChannel } = await import("@orvlet/rpc");
  const { ServiceChannels } = await import("@orvlet/shared");
  const { createTaskWindowReadOnlyLeaseChannelServer } = await import("../../desktop/src/host/taskWindowReadOnlyLease.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { DesignCanvasView } = await import("../src/design-canvas/DesignCanvasView.js");
  const { useAppKeyboard } = await import("../src/hooks/useAppKeyboard.js");
  let clears = 0;
  // The window's real app shortcut dispatcher with its default bindings (Shift+Escape is Clear all
  // unread), mounted before the canvas as in the app shell: its window capture listener is
  // registered first, so it sees every key before a presentation opened later does.
  function AppShortcuts() {
    useAppKeyboard({ clearAllUnread: () => void (clears += 1) });
    return null;
  }
  const project = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row760-canvas-")));
  const owner = withDesignDocuments(
    createArtifactStore({ rootDir: join(project, ".store") }),
    async ({ taskId, workspacePath }) => taskId === "task" && workspacePath === project,
  );
  let artifactService: IArtifactService = owner;
  if (options.leased) {
    // The task window's real read-only lease in front of the owner Host's artifact service.
    let channel: import("@orvlet/rpc").IServerChannel<string> | undefined;
    const server = createTaskWindowReadOnlyLeaseChannelServer<string>(
      { registerChannel(_name, value) { channel = value; } },
      { workspacePath: project },
    );
    server.registerChannel(ServiceChannels.Artifacts, ProxyChannel.fromService<string>(owner));
    artifactService = ProxyChannel.toService<IArtifactService>({
      call: (method, args, cancellation) => channel!.call("fixture", method, args, cancellation),
      listen: (event, args) => channel!.listen("fixture", event, args),
    });
  }
  const mounts = new ArtifactMountStore(join(project, ".mounts"));
  await mounts.reset();
  const windowRequests: OpenTaskWindowRequest[] = [];
  // The window's interface zoom (level 1 = 110 %), as Main reports it.
  let zoomListener: ((state: { zoomLevel: number }) => void) | undefined;
  const platform = {
    getDesktopZoomLevel: async () => ({ zoomLevel: 1 }),
    onDesktopZoomLevelChanged: (handler: (state: { zoomLevel: number }) => void) => {
      zoomListener = handler;
      return () => {
        if (zoomListener === handler) zoomListener = undefined;
      };
    },
    artifacts: {
      mount: (request: Parameters<typeof mounts.mount>[0]) => mounts.mount(request),
      // No Chromium in JSDOM: thumbnail capture qualifies no native behavior.
      captureThumbnail: async () => ({}),
    },
    openTaskWindow: (request: OpenTaskWindowRequest) => void windowRequests.push(request),
  } as unknown as IPlatformService;
  const services = { artifactService, fileService: createFileService() } as unknown as IServiceAccessor;
  const tab = {
    id: "canvas",
    type: "artifact",
    workspaceKey: project,
    workspacePath: project,
    taskId: "task",
    target: { kind: "design-canvas", title: "Design canvas" },
  } as import("../src/artifacts/artifactSidePaneTab.js").ArtifactSidePaneTab;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <TooltipProvider>
                <AppShortcuts />
                <DesignCanvasView tab={tab} isVisible />
              </TooltipProvider>
            </OrvletIntlProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  const dispose = async () => {
    await act(async () => root.unmount());
    container.remove();
    await rm(project, { recursive: true, force: true });
  };
  const setInterfaceZoomLevel = (zoomLevel: number) => act(async () => zoomListener?.({ zoomLevel }));
  return {
    project,
    owner,
    artifactService,
    container,
    windowRequests,
    setInterfaceZoomLevel,
    clearAllUnreadRuns: () => clears,
    dispose,
  };
}

type MountedCanvas = Awaited<ReturnType<typeof mountCanvas>>;

const testId = (root: ParentNode, id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (root: ParentNode, id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

/**
 * Presses Space on a focused control the way Chromium does: the key's default action presses a
 * focused button unless a keydown handler canceled it. JSDOM has no such activation behavior, so
 * this models only that rule; whether real Electron delivers it is part of the real-app run.
 */
async function pressSpaceOn(target: HTMLElement) {
  const event = await act(async () => key(target, { key: " " }));
  if (!event.defaultPrevented && target.matches("button:not([disabled])")) {
    await act(async () => target.click());
  }
  return event;
}

/** Presents the first deck and checks the keys, buttons, focus and Escape isolation. */
async function presentFirstDeck(canvas: MountedCanvas) {
  const { container } = canvas;
  // The task view's real Escape-to-stop predicate, bubbling on the window like SessionPane's.
  let stops = 0;
  let reachedDocument = 0;
  const onWindowKey = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !shouldIgnoreEscapeForStopGeneration(event)) stops += 1;
  };
  const onDocumentKey = () => {
    reachedDocument += 1;
  };
  window.addEventListener("keydown", onWindowKey);
  document.addEventListener("keydown", onDocumentKey);
  try {
    // The app shortcut is live in this window: Shift+Escape clears all unread outside a presentation.
    const clearsBefore = canvas.clearAllUnreadRuns();
    await act(async () => void key(document.body, { key: "Escape", shiftKey: true }));
    assert.equal(canvas.clearAllUnreadRuns(), clearsBefore + 1, "the window's Clear all unread shortcut is active");
    reachedDocument = 0;

    const present = testId(container, "design-deck-present") as HTMLButtonElement;
    present.focus();
    assert.ok(document.activeElement === present, "the Present button has focus");
    await act(async () => present.click());
    const dialog = testId(document.body, "design-presentation")!;
    assert.ok(dialog, "the presentation is open");
    assert.equal(dialog.getAttribute("role"), "dialog");
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    // Compare identities as booleans: a failing assertion would otherwise inspect a whole JSDOM tree.
    assert.ok(document.activeElement === dialog, "the presentation takes keyboard focus");
    const counter = () => testId(document.body, "design-presentation-counter")!.textContent?.trim();
    const control = (id: "previous" | "next" | "end") =>
      testId(document.body, `design-presentation-${id}`) as HTMLButtonElement;
    assert.equal(counter(), "1 / 3");
    const scale = presentationSlideScale(window.innerWidth, window.innerHeight);
    const slide = testId(document.body, "design-presentation-slide")!;
    assert.equal(slide.style.width, `${DESIGN_SLIDE_SIZE.width * scale}px`);
    assert.equal(slide.style.height, `${DESIGN_SLIDE_SIZE.height * scale}px`);
    assert.match(slide.textContent ?? "", /Title of the talk/u);

    await act(async () => void key(document.activeElement!, { key: "ArrowRight" }));
    assert.equal(counter(), "2 / 3");
    assert.match(testId(document.body, "design-presentation-slide")!.textContent ?? "", /The problem/u);
    await act(async () => void key(document.activeElement!, { key: "End" }));
    assert.equal(counter(), "3 / 3");
    await act(async () => void key(document.activeElement!, { key: " " }));
    assert.equal(counter(), "3 / 3", "the last slide stays");
    assert.equal(control("next").disabled, true);
    await act(async () => control("previous").click());
    assert.equal(counter(), "2 / 3");
    await act(async () => void key(document.activeElement!, { key: "Home" }));
    assert.equal(counter(), "1 / 3");
    await act(async () => testId(document.body, "design-presentation-slide")!.click());
    assert.equal(counter(), "2 / 3", "clicking the slide goes forward");
    assert.equal(reachedDocument, 0, "presentation keys stop before the rest of the window");

    const shortcut = await act(async () => key(document.activeElement!, { key: "ArrowRight", metaKey: true }));
    assert.equal(counter(), "2 / 3", "Command shortcuts are left to the app");
    assert.equal(shortcut.defaultPrevented, false);
    assert.equal(reachedDocument, 1);

    // Shift+Escape is the window's Clear all unread shortcut, which runs first: one press does
    // that one thing. It neither also ends the presentation nor reaches Escape-to-stop.
    const clearsInPresentation = canvas.clearAllUnreadRuns();
    const shiftEscape = await act(async () => key(document.activeElement!, { key: "Escape", shiftKey: true }));
    assert.equal(canvas.clearAllUnreadRuns(), clearsInPresentation + 1, "the app shortcut ran once");
    assert.equal(shiftEscape.defaultPrevented, true);
    assert.ok(testId(document.body, "design-presentation"), "a key an app shortcut took does not also end the presentation");
    assert.equal(counter(), "2 / 3");
    assert.equal(stops, 0);
    assert.equal(reachedDocument, 2, "the presentation leaves a key an app shortcut took");

    // Tab and Shift+Tab cycle through the presentation's own controls and never leave it.
    const tabOrder = [control("previous"), control("next"), control("end"), dialog];
    for (const [step, expected] of tabOrder.entries()) {
      await act(async () => void key(document.activeElement!, { key: "Tab" }));
      assert.ok(document.activeElement === expected, `Tab ${step + 1} stays on the presentation's controls`);
    }
    await act(async () => void key(document.activeElement!, { key: "Tab", shiftKey: true }));
    assert.ok(document.activeElement === tabOrder[2], "Shift+Tab wraps to the last control");
    await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === dialog);
    assert.equal(reachedDocument, 2, "Tab inside the presentation stops there too");

    // Space presses the focused Previous or Next button (once), like Enter does.
    await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === control("previous"));
    const spaceOnPrevious = await pressSpaceOn(control("previous"));
    assert.equal(spaceOnPrevious.defaultPrevented, false, "Space is left to the focused button");
    assert.equal(counter(), "1 / 3", "Space on Previous goes back one slide, not forward");
    // Previous is now disabled: focus must stay in the presentation, not fall behind it.
    assert.equal(control("previous").disabled, true);
    assert.ok(document.activeElement === dialog, "focus moves to the presentation when its button is disabled");
    await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === control("next"), "Tab skips the disabled Previous");
    await pressSpaceOn(control("next"));
    assert.equal(counter(), "2 / 3");
    assert.ok(document.activeElement === control("next"));
    await pressSpaceOn(control("next"));
    assert.equal(counter(), "3 / 3");
    assert.equal(control("next").disabled, true);
    assert.ok(document.activeElement === dialog, "focus stays in the presentation on the last slide");
    assert.equal(reachedDocument, 2, "Space on a presentation button stops there too");

    // The built app's Chromium can drop focus from the just-disabled button before the layout
    // effect runs (seen in the real-app run). Model that: setting `disabled` on the focused element
    // blurs it at once. Focus must still end on the presentation, not on the body.
    await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === control("previous"));
    await pressSpaceOn(control("previous"));
    assert.equal(counter(), "2 / 3");
    assert.ok(document.activeElement === control("previous"));
    // React may set the attribute or the property; both are modelled. JSDOM ignores blur() on a
    // disabled element, so the focused button is blurred just before it is disabled.
    const setAttribute = Element.prototype.setAttribute;
    const disabledProperty = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, "disabled")!;
    let droppedToBody = false;
    const dropIfFocused = (element: Element, disabling: boolean) => {
      if (!disabling || element !== document.activeElement) return;
      (element as HTMLElement).blur();
      droppedToBody = document.activeElement === document.body;
    };
    Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
      if (name === "disabled") dropIfFocused(this, true);
      setAttribute.call(this, name, value);
    };
    Object.defineProperty(HTMLButtonElement.prototype, "disabled", {
      ...disabledProperty,
      set(this: HTMLButtonElement, value: boolean) {
        dropIfFocused(this, Boolean(value));
        disabledProperty.set!.call(this, value);
      },
    });
    try {
      await pressSpaceOn(control("previous"));
    } finally {
      Element.prototype.setAttribute = setAttribute;
      Object.defineProperty(HTMLButtonElement.prototype, "disabled", disabledProperty);
    }
    assert.equal(counter(), "1 / 3");
    assert.ok(droppedToBody, "the model dropped focus to the body when Previous became disabled");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(document.activeElement === dialog, "focus comes back to the presentation after the browser dropped it");
    await act(async () => void key(document.activeElement!, { key: "End" }));
    assert.equal(counter(), "3 / 3");
    assert.ok(document.activeElement === dialog);

    // Chromium moves focus to the body when the focused element goes away; Tab and Shift+Tab then
    // bring it back into the presentation instead of reaching the controls hidden behind it.
    await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === control("previous"));
    (document.activeElement as HTMLElement).blur();
    assert.ok(document.activeElement === document.body);
    const tabFromBody = await act(async () => key(document.body, { key: "Tab" }));
    assert.equal(tabFromBody.defaultPrevented, true);
    assert.ok(document.activeElement === control("previous"), "Tab from nothing focused enters the presentation");
    (document.activeElement as HTMLElement).blur();
    await act(async () => void key(document.body, { key: "Tab", shiftKey: true }));
    assert.ok(document.activeElement === control("end"), "Shift+Tab from nothing focused enters at the last control");
    assert.equal(reachedDocument, 2);

    const escape = await act(async () => key(document.activeElement!, { key: "Escape" }));
    assert.equal(escape.defaultPrevented, true);
    assert.ok(!testId(document.body, "design-presentation"), "Escape ends the presentation");
    assert.equal(stops, 0, "Escape that ends a presentation never reaches Escape-to-stop");
    assert.equal(reachedDocument, 2);
    assert.ok(document.activeElement === present, "focus returns to the Present button");

    // Space on a focused End ends the presentation.
    await act(async () => present.click());
    assert.equal(counter(), "1 / 3");
    for (let step = 0; step < 2; step++) await act(async () => void key(document.activeElement!, { key: "Tab" }));
    assert.ok(document.activeElement === control("end"), "Tab reaches End past the disabled Previous");
    await pressSpaceOn(control("end"));
    assert.ok(!testId(document.body, "design-presentation"), "Space on End closes the presentation");
    assert.ok(document.activeElement === present);
    await act(async () => present.click());
    await act(async () => control("end").click());
    assert.ok(!testId(document.body, "design-presentation"), "End closes the presentation");
    assert.equal(stops, 0);
  } finally {
    window.removeEventListener("keydown", onWindowKey);
    document.removeEventListener("keydown", onDocumentKey);
  }
}

if (!role) {
  test("slide page, presentation scale and presentation keys", () => {
    assert.equal(DESIGN_SLIDE_PAGE.width * DESIGN_SLIDE_CONTENT_SCALE, DESIGN_SLIDE_SIZE.width);
    assert.equal(DESIGN_SLIDE_PAGE.height * DESIGN_SLIDE_CONTENT_SCALE, DESIGN_SLIDE_SIZE.height);
    assert.deepEqual(DESIGN_SLIDE_PAGE, { width: 640, height: 360 });
    const wide = presentationSlideScale(1920, 1080);
    assert.equal(wide, ((1080 - DESIGN_PRESENTATION_CONTROLS_HEIGHT) * 0.96) / 720, "height limits a wide window");
    const tall = presentationSlideScale(800, 1200);
    assert.equal(tall, (800 * 0.96) / 1280, "width limits a tall window");
    assert.ok(DESIGN_SLIDE_SIZE.width * wide <= 1920 && DESIGN_SLIDE_SIZE.height * wide <= 1080 - DESIGN_PRESENTATION_CONTROLS_HEIGHT);
    assert.equal(presentationSlideScale(10, 10), 0.1);
    assert.equal(presentationSlideScale(Number.NaN, Number.POSITIVE_INFINITY), 0.1);
    assert.equal(designGuestZoomFactor(0.4, 1), 0.4);
    assert.equal(designGuestZoomFactor(0.5, 1.21), 0.5 * 1.21);
    assert.equal(designGuestZoomFactor(0.4, Number.NaN), 0.4, "an unknown interface zoom counts as 100 %");
    assert.equal(designGuestZoomFactor(0, 1.1), 1.1);
    assert.equal(presentationKey("ArrowDown", 0, 3), 1);
    assert.equal(presentationKey("ArrowUp", 2, 3), 1);
    assert.equal(presentationKey("PageDown", 0, 0), 0, "an empty count never yields -1");
    assert.equal(presentationKeyForEvent({ key: "ArrowRight" }, 0, 3), 1);
    assert.equal(presentationKeyForEvent({ key: "ArrowRight", metaKey: true }, 0, 3), null);
    assert.equal(presentationKeyForEvent({ key: "Escape", ctrlKey: true }, 0, 3), null);
    assert.equal(presentationKeyForEvent({ key: "ArrowLeft", altKey: true }, 1, 3), null);
    assert.equal(presentationKeyForEvent({ key: " ", isComposing: true }, 0, 3), null);
    assert.equal(presentationKeyForEvent({ key: "Escape", shiftKey: true } as never, 0, 3), "exit");
    // A key a window shortcut already handled (Shift+Escape is Clear all unread) is left to it.
    assert.equal(presentationKeyForEvent({ key: "Escape", shiftKey: true, defaultPrevented: true } as never, 0, 3), null);
    assert.equal(presentationKeyForEvent({ key: "ArrowRight", defaultPrevented: true } as never, 0, 3), null);
  });

  test("the side pane opens the canvas only through an opener of its exact workspace", async () => {
    const local = { available: true, workspacePath: "/p" };
    const scope = { taskId: "task", workspacePath: "/p" };
    assert.equal(designCanvasOpenerServes(local, scope), true);
    assert.equal(designCanvasOpenerServes({ ...local, workspaceIdentity: "/p" }, scope), true);
    assert.equal(designCanvasOpenerServes(local, { ...scope, taskId: null }), false, "a draft has no item");
    assert.equal(designCanvasOpenerServes({ ...local, available: false }, scope), false);
    assert.equal(designCanvasOpenerServes(null, scope), false);
    assert.equal(designCanvasOpenerServes(local, { ...scope, workspacePath: "/q" }), false);
    const remote = { ...local, workspaceIdentity: "remote:ssh:a:/p", remoteSessionId: "s1" };
    const remoteScope = { ...scope, workspaceIdentity: "remote:ssh:a:/p", remoteSessionId: "s1" };
    assert.equal(designCanvasOpenerServes(remote, remoteScope), true);
    assert.equal(designCanvasOpenerServes(remote, scope), false, "a path alone never matches a remote workspace");
    assert.equal(designCanvasOpenerServes(remote, { ...remoteScope, remoteSessionId: "s2" }), false);
    assert.equal(designCanvasOpenerServes(remote, { ...remoteScope, workspaceIdentity: "remote:ssh:b:/p" }), false);

    const { ArtifactOpenerProvider } = await import("../src/artifacts/ArtifactOpenerContext.js");
    const { useOpenDesignCanvas } = await import("../src/design-canvas/useOpenDesignCanvas.js");
    const { openArtifactSidePane } = await import("../src/artifacts/openArtifactSidePane.js");
    const opened: OpenArtifactRequest[] = [];
    let action: (() => void) | undefined;
    function Probe(props: { scope: Parameters<typeof useOpenDesignCanvas>[0] }) {
      action = useOpenDesignCanvas(props.scope);
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (scope: Parameters<typeof useOpenDesignCanvas>[0], provider: { workspaceIdentity?: string; remoteSessionId?: string } = {}) =>
      act(async () =>
        root.render(
          <ArtifactOpenerProvider available taskId="task" workspacePath="/p" {...provider} onOpen={(request) => opened.push(request)}>
            <Probe scope={scope} />
          </ArtifactOpenerProvider>,
        ),
      );
    try {
      await render({ taskId: "task", workspacePath: "/p" });
      assert.equal(typeof action, "function");
      action!();
      action!();
      assert.deepEqual(opened[0], {
        taskId: "task",
        workspacePath: "/p",
        target: { kind: "design-canvas", title: "Design canvas" },
      });
      const state = openArtifactSidePane(openArtifactSidePane(null, opened[0]!), opened[1]!);
      assert.equal(state.tabs.length, 1, "opening it again focuses the one canvas tab of the task");
      await render({ taskId: null, workspacePath: "/p" });
      assert.equal(action, undefined, "no task, no item");
      await render({ taskId: "task", workspacePath: "/p" }, { workspaceIdentity: "remote:ssh:a:/p", remoteSessionId: "s1" });
      assert.equal(action, undefined, "the pane's local scope never opens through a remote opener");
      await render(
        { taskId: "task", workspacePath: "/p", workspaceIdentity: "remote:ssh:a:/p", remoteSessionId: "s1" },
        { workspaceIdentity: "remote:ssh:a:/p", remoteSessionId: "s1" },
      );
      action!();
      assert.deepEqual(opened.at(-1), {
        taskId: "task",
        workspacePath: "/p",
        workspaceIdentity: "remote:ssh:a:/p",
        remoteSessionId: "s1",
        target: { kind: "design-canvas", title: "Design canvas" },
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("main window: new prototype and deck, device sizes, readable 16:9 slides, Present and Open in a window", async (t) => {
    testDom.window.history.replaceState(null, "", "/?windowRole=main");
    const canvas = await mountCanvas({ leased: false });
    t.after(canvas.dispose);
    const { container, project } = canvas;
    await waitFor(() => Boolean(testId(container, "design-empty")), "empty board");
    assert.ok(!testId(container, "design-read-only-note"), "the main window offers starter buttons");

    await act(async () => testId(container, "design-new-prototype")!.click());
    await waitFor(() => Boolean(container.querySelector('webview[src^="orvlet-artifact://"]')), "prototype frame");
    assert.equal(await readFile(join(project, "design", "prototype-1.html"), "utf8"), DESIGN_PROTOTYPE_TEMPLATE);
    const viewport = () => testId(container, "design-prototype-viewport")!;
    assert.equal(viewport().getAttribute("data-device"), "desktop");
    assert.equal(viewport().style.width, `${1280 * 0.4}px`);
    // The frame's border must not take guest width: 1280 at board zoom is the content box.
    assert.ok(viewport().className.split(/\s+/u).includes("box-content"), viewport().className);
    assert.equal(viewport().style.height, `${800 * 0.4}px`);
    assert.equal(
      testId(container, "design-prototype-webview")!.getAttribute("partition"),
      "persist:orvlet-artifacts",
      "prototypes render only in the artifact sandbox",
    );
    // JSDOM has no guest: record the zoom factor the frame gives the webview element.
    const applied: number[] = [];
    const webview = testId(container, "design-prototype-webview") as HTMLElement & { setZoomFactor?: (factor: number) => void };
    webview.setZoomFactor = (factor) => void applied.push(factor);
    await act(async () => void webview.dispatchEvent(new testDom.window.Event("dom-ready")));
    assert.equal(applied.at(-1), designGuestZoomFactor(0.4, 1.1), "board zoom times the 110 % interface zoom");
    await canvas.setInterfaceZoomLevel(2);
    assert.equal(applied.at(-1), designGuestZoomFactor(0.4, Math.pow(1.1, 2)), "re-applied when the interface zoom changes");
    assert.equal(viewport().getAttribute("data-guest-zoom"), String(designGuestZoomFactor(0.4, Math.pow(1.1, 2))));
    const device = testId(container, "design-device") as HTMLButtonElement;
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    for (const [id, label, width, height] of [["tablet", "Tablet", 834, 1112], ["phone", "Phone", 390, 844]] as const) {
      await act(async () =>
        device.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
      );
      const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (candidate) => candidate.textContent?.trim() === label,
      )!;
      await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
      assert.equal(viewport().getAttribute("data-device"), id);
      assert.equal(viewport().style.width, `${width * 0.4}px`);
      assert.equal(viewport().style.height, `${height * 0.4}px`);
      assert.match(testId(container, "design-prototype")!.textContent ?? "", new RegExp(`${width}×${height}`, "u"));
    }
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click());
    assert.equal(viewport().style.width, `${390 * (0.4 + 0.1)}px`, "the board zoom scales the device frame");
    assert.equal(applied.at(-1), designGuestZoomFactor(0.4 + 0.1, Math.pow(1.1, 2)), "and the guest page zoom");

    await act(async () => testId(container, "design-new-deck")!.click());
    await waitFor(() => all(container, "design-slide").length === 3, "three slides");
    assert.equal(await readFile(join(project, "design", "deck-1.slides.md"), "utf8"), DESIGN_SLIDES_TEMPLATE);
    const slideZoom = (0.4 + 0.1) * 0.5;
    for (const slide of all(container, "design-slide")) {
      assert.equal(slide.style.width, `${1280 * slideZoom}px`);
      assert.equal(slide.style.height, `${720 * slideZoom}px`);
      const page = testId(slide, "design-slide-page")!;
      assert.equal(page.style.width, "640px");
      assert.equal(page.style.height, "360px");
      assert.equal(page.style.transform, "scale(2)", "slide text is laid out on the page and scaled to slide size");
    }
    assert.match(all(container, "design-slide")[0]!.textContent ?? "", /Title of the talk/u);
    assert.match(testId(container, "design-deck")!.textContent ?? "", /3 slides/u);

    await presentFirstDeck(canvas);

    await act(async () => testId(container, "design-open-window")!.click());
    assert.deepEqual(canvas.windowRequests, [{ taskId: "task", workspacePath: project, view: "design" }]);
  });

  test("a popped-out canvas presents in the pane's own window", async (t) => {
    const canvas = await mountCanvas({ leased: false });
    t.after(canvas.dispose);
    const { container } = canvas;
    await waitFor(() => Boolean(testId(container, "design-empty")), "empty board");
    await act(async () => testId(container, "design-new-deck")!.click());
    await waitFor(() => all(container, "design-slide").length === 3, "three slides");
    // Popping a side-pane tab out moves the pane's DOM host into the child window's document
    // (specs/side-pane-popout-v153-row-1390.md); nothing else tells the canvas where it now lives.
    const { JSDOM } = await import("jsdom");
    const child = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://localhost/popout",
      pretendToBeVisual: true,
    });
    Object.defineProperty(child.window, "innerWidth", { configurable: true, value: 800 });
    Object.defineProperty(child.window, "innerHeight", { configurable: true, value: 600 });
    const childDocument = child.window.document;
    const sourceSlot = container.parentElement!;
    const childKey = (target: EventTarget, init: KeyboardEventInit) => {
      const event = new child.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event;
    };
    await act(async () => void childDocument.body.append(container));
    try {
      assert.ok(container.ownerDocument === childDocument, "the canvas now lives in the pane's window");
      const present = testId(container, "design-deck-present") as HTMLButtonElement;
      present.focus();
      assert.ok(childDocument.activeElement === present);
      await act(async () => present.click());
      const dialog = childDocument.body.querySelector<HTMLElement>('[data-testid="design-presentation"]');
      assert.ok(dialog, "the presentation renders in the pane's window");
      assert.ok(!document.querySelector('[data-testid="design-presentation"]'), "and not in the source window");
      assert.ok(childDocument.activeElement === dialog, "focus moves in the pane's window");
      const slide = childDocument.body.querySelector<HTMLElement>('[data-testid="design-presentation-slide"]')!;
      assert.equal(slide.style.width, `${DESIGN_SLIDE_SIZE.width * presentationSlideScale(800, 600)}px`, "sized to the pane's window");
      const counter = () => childDocument.body.querySelector('[data-testid="design-presentation-counter"]')!.textContent?.trim();
      await act(async () => void key(document.body, { key: "ArrowRight" }));
      assert.equal(counter(), "1 / 3", "keys in the source window do not drive it");
      await act(async () => void childKey(dialog!, { key: "ArrowRight" }));
      assert.equal(counter(), "2 / 3");
      await act(async () => void childKey(dialog!, { key: "Escape" }));
      assert.ok(!childDocument.querySelector('[data-testid="design-presentation"]'), "Escape in the pane's window ends it");
      assert.ok(childDocument.activeElement === present, "focus returns to Present in the pane's window");

      // Closing the pop-out window while presenting there ends the presentation.
      await act(async () => present.click());
      assert.ok(childDocument.querySelector('[data-testid="design-presentation"]') !== null);
      await act(async () => void child.window.dispatchEvent(new child.window.Event("pagehide")));
      assert.ok(!childDocument.querySelector('[data-testid="design-presentation"]'), "closing the pane's window ends it");
      assert.ok(!document.querySelector('[data-testid="design-presentation"]'), "and it does not reappear in the source window");
    } finally {
      // Dock the pane again before the canvas unmounts, as closing the pop-out does.
      await act(async () => void sourceSlot.append(container));
      child.window.close();
    }
  });

  test("read-only task window: owner-saved frames and Present, no starter buttons", async () => {
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const env: NodeJS.ProcessEnv = { ...process.env, ORVLET_ROW760_CANVAS_ROLE: "task" };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(
      process.execPath,
      [
        ...process.execArgv.filter((arg) => !arg.startsWith("--inspect")),
        "--test",
        "--test-name-pattern=^row760 task window canvas$",
        fileURLToPath(import.meta.url),
      ],
      { env, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(child.signal, null, "the task-window worker must settle normally");
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /row760 task window canvas/u);
    assert.match(child.stdout, /(?:ℹ pass 1|# pass 1)/u, "the worker ran one passing test");
  });
} else {
  test("row760 task window canvas", async (t) => {
    // Each worker is its own renderer realm: the window role helper caches the page URL's role.
    testDom.window.history.replaceState(null, "", "/?windowRole=task");
    Object.defineProperty(globalThis, "location", { configurable: true, value: testDom.window.location });
    const { isTaskWindow } = await import("../src/lib/desktopWindowRole.js");
    assert.equal(isTaskWindow(), true);
    const canvas = await mountCanvas({ leased: true });
    t.after(canvas.dispose);
    const { container, project, owner } = canvas;
    // The owner window captured a prototype and a deck; the task window only reads saved versions.
    const prototypePath = join(project, "prototype.html");
    const deckPath = join(project, "talk.slides.md");
    await writeFile(prototypePath, "<!doctype html><h1>Saved prototype</h1>");
    await writeFile(deckPath, DESIGN_SLIDES_TEMPLATE);
    await owner.captureVersion({ taskId: "task", path: prototypePath });
    await owner.captureVersion({ taskId: "task", path: deckPath });
    await waitFor(
      () => Boolean(container.querySelector('webview[src^="orvlet-artifact://"]')) && all(container, "design-slide").length === 3,
      "owner-saved frames in the task window",
    );
    for (const id of ["design-new-prototype", "design-new-deck", "design-new-scene", "design-open-window", "design-decision-document"]) {
      assert.ok(!testId(container, id), `${id} is not offered in a read-only task window`);
    }
    const { DESIGN_READ_ONLY_WINDOW_NOTE } = await import("../src/design-canvas/DesignCanvasView.js");
    assert.equal(testId(container, "design-read-only-note")!.textContent, DESIGN_READ_ONLY_WINDOW_NOTE);
    await assert.rejects(
      canvas.artifactService.createDesignDocument!({ taskId: "task", workspacePath: project, kind: "prototype" }),
      (error: Error & { code?: string }) => error.code === "WORKSPACE_READ_ONLY_LEASE",
      "the lease refuses starter files, which is why the buttons are hidden",
    );
    assert.ok(testId(container, "design-device"), "device presets still work");
    await presentFirstDeck(canvas);
  });
}
