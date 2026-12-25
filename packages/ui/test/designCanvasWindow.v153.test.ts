// Row 760: an existing task window can be asked to show the design canvas safely.
import assert from "node:assert/strict";
import test from "node:test";
import { taskWindowViewRequestSchema } from "@orvlet/shared";
import { matchesDesignCanvasViewRequest } from "../src/design-canvas/InitialDesignCanvasOpener.js";

test("design view requests are strict and only open in their matching active task", () => {
  const request = { taskId: "task-1", workspacePath: "/project", view: "design" } as const;
  assert.deepEqual(taskWindowViewRequestSchema.parse(request), request);
  assert.equal(
    matchesDesignCanvasViewRequest("task-1", "/project", undefined, undefined, request),
    true,
  );
  assert.equal(
    matchesDesignCanvasViewRequest("task-1", "/other", undefined, undefined, request),
    false,
  );
  assert.equal(
    matchesDesignCanvasViewRequest("task-2", "/project", undefined, undefined, request),
    false,
  );
  assert.equal(
    matchesDesignCanvasViewRequest(null, "/project", undefined, undefined, request),
    false,
  );
  assert.equal(
    taskWindowViewRequestSchema.safeParse({ ...request, unexpected: true }).success,
    false,
  );
});

test("design view requests match the complete workspace identity and remote session", () => {
  const local = { taskId: "task-1", workspacePath: "/project", view: "design" } as const;
  const remote = {
    ...local,
    workspaceIdentity: "remote:ssh:host:/project",
    remoteSessionId: "session-1",
  } as const;
  assert.equal(taskWindowViewRequestSchema.safeParse(remote).success, true);
  assert.equal(
    matchesDesignCanvasViewRequest(
      "task-1",
      "/project",
      "remote:ssh:host:/project",
      "session-1",
      remote,
    ),
    true,
  );
  assert.equal(
    matchesDesignCanvasViewRequest("task-1", "/project", undefined, undefined, remote),
    false,
  );
  assert.equal(
    matchesDesignCanvasViewRequest(
      "task-1",
      "/project",
      "remote:ssh:other:/project",
      "session-1",
      remote,
    ),
    false,
  );
  assert.equal(
    matchesDesignCanvasViewRequest(
      "task-1",
      "/project",
      "remote:ssh:host:/project",
      "session-2",
      remote,
    ),
    false,
  );
  assert.equal(
    matchesDesignCanvasViewRequest(
      "task-1",
      "/other",
      "remote:ssh:host:/project",
      "session-1",
      remote,
    ),
    false,
  );
});


// Each worker is a separate renderer realm: the production role helper caches its URL role.
const mountedRole = process.env.ORVLET_ROW760_MOUNTED_ROLE;
if (!mountedRole) {
  test("interactive owner still captures and renders saved prototype and slide frames", async () => {
    await runMountedWorker("main");
  });
  test("read-only child renders owner-saved versions, follows captured updates and discards late replies", async () => {
    await runMountedWorker("task");
  });
  for (const scope of ["task", "service", "remote", "resolved-remote", "workspace"] as const) {
    test(`read-only scope ${scope} replacement waits for its owning metadata before any version read`, async () => {
      await runMountedWorker(`scope-${scope}`);
    });
  }
} else {
  test("row760 mounted worker", async () => {
    if (mountedRole.startsWith("scope-")) await checkMountedScope(mountedRole.slice(6));
    else await checkMountedFrames(mountedRole);
  });
}

async function runMountedWorker(role: string) {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const env: NodeJS.ProcessEnv = { ...process.env, ORVLET_ROW760_MOUNTED_ROLE: role };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [
    ...process.execArgv.filter((arg) => !arg.startsWith("--inspect")), "--test", "--test-name-pattern=^row760 mounted worker$",
    fileURLToPath(import.meta.url),
  ], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(child.signal, null, "mounted worker must settle normally");
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /row760 mounted worker/, "the actual mounted worker must execute");
  assert.match(child.stdout, /(?:ℹ pass 1|# pass 1)/, "the worker must report one executed passing test");
}

async function checkMountedScope(replacement: string) {
  const { testDom } = await import("./domGlobals.js");
  testDom.window.history.replaceState(null, "", "/?windowRole=task");
  Object.defineProperty(globalThis, "location", { configurable: true, value: testDom.window.location });
  const React = await import("react");
  Object.assign(globalThis, { React });
  const { act, createElement: h } = React;
  const { createRoot } = await import("react-dom/client");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ProxyChannel } = await import("@orvlet/rpc");
  const { ServiceChannels } = await import("@orvlet/shared");
  const { createArtifactStore } = await import("../../services/src/artifacts/artifactStore.js");
  const { createFileService } = await import("../../services/src/file/fileService.js");
  const { createTaskWindowReadOnlyLeaseChannelServer } = await import("../../desktop/src/host/taskWindowReadOnlyLease.js");
  const { ArtifactMountStore } = await import("../../desktop/src/main/artifacts/artifactMountStore.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { useFileArtifact } = await import("../src/artifacts/useFileArtifact.js");
  const { registerRemoteWorkspaceSession, unregisterRemoteWorkspaceSession, bindRemoteWorkspaceIdentity } =
    await import("../src/store/remoteWorkspaceSessionStore.js");
  const { isTaskWindow } = await import("../src/lib/desktopWindowRole.js");
  assert.equal(isTaskWindow(), true);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-design-canvas-scope-"));
  const file = join(dir, "prototype.html");
  const storeA = createArtifactStore({ rootDir: join(dir, "store-a") });
  const storeB = replacement === "service" ? createArtifactStore({ rootDir: join(dir, "store-b") }) : storeA;
  const taskA = "owner-a", taskB = replacement === "task" ? "owner-b" : taskA;
  await writeFile(file, "<!doctype html><h1>Owner A</h1>");
  const a = (await storeA.captureVersion({ taskId: taskA, path: file })).artifact;
  const canonicalFile = a.path;
  let b = a;
  if (replacement === "task" || replacement === "service") {
    await writeFile(file, "<!doctype html><h1>Owner B</h1>");
    b = (await storeB.captureVersion({ taskId: taskB, path: file })).artifact;
    assert.notEqual(a.latestVersionHash, b.latestVersionHash);
  }
  const calls: Array<{ owner: string; method: string; args: unknown }> = [];
  let holdNextLookup = false, lookupHeld = false, releaseLookup: (() => void) | undefined;
  const makeServices = (owner: typeof storeA, name: string) => {
    let channel: import("@orvlet/rpc").IServerChannel<string>;
    const base: import("@orvlet/rpc").IChannelServer<string> = {
      registerChannel(_name, value) { channel = value; },
    };
    const server = createTaskWindowReadOnlyLeaseChannelServer(base);
    const original = ProxyChannel.fromService<string>(owner);
    server.registerChannel(ServiceChannels.Artifacts, {
      listen: (ctx, event, args) => original.listen(ctx, event, args),
      async call(ctx, method, args, cancellation) {
        if (holdNextLookup && method === "listArtifacts") {
          holdNextLookup = false; lookupHeld = true;
          await new Promise<void>((resolve) => { releaseLookup = resolve; });
        }
        return original.call(ctx, method, args, cancellation);
      },
    });
    const artifactService = ProxyChannel.toService<import("@orvlet/services").IArtifactService>({
      call(method, args, cancellation) {
        calls.push({ owner: name, method, args });
        return channel.call("fixture", method, args, cancellation);
      },
      listen: (event, args) => channel.listen("fixture", event, args),
    });
    return { artifactService, fileService: createFileService() } as unknown as import("@orvlet/services").IServiceAccessor;
  };
  const servicesA = makeServices(storeA, "a");
  const servicesB = replacement === "service" ? makeServices(storeB, "b") : servicesA;
  const mounts = new ArtifactMountStore(join(dir, "main-cache"));
  await mounts.reset();
  let thumbnailCalls = 0;
  const platform = { artifacts: {
    mount: (request: import("@orvlet/shared/artifacts").ArtifactMountRequest) => mounts.mount(request),
    captureThumbnail: async () => { thumbnailCalls++; return {}; },
  } } as unknown as import("@orvlet/shared").IPlatformService;
  const tabA: import("../src/artifacts/artifactSidePaneTab.js").ArtifactSidePaneTab = {
    id: "canvas", type: "artifact", workspaceKey: dir, workspacePath: dir,
    taskId: taskA, target: { kind: "file", path: canonicalFile, title: "Prototype" },
  };
  const tabB = { ...tabA, taskId: taskB };
  const remote = ["remote", "resolved-remote", "workspace"].includes(replacement);
  if (remote) {
    // Real registry resolution, with the same public proxy aliased by two controlled sessions.
    // No remote transport or network acceptance is claimed by this renderer-source test.
    registerRemoteWorkspaceSession({ sessionId: "scope-a", services: servicesA });
    registerRemoteWorkspaceSession({ sessionId: "scope-b", services: servicesA });
    tabA.workspaceIdentity = "remote:ssh:fixture-a:" + dir;
    tabA.remoteSessionId = replacement === "resolved-remote" ? undefined : "scope-a";
    tabB.workspaceIdentity = replacement === "workspace" ? "remote:ssh:fixture-b:" + dir : tabA.workspaceIdentity;
    tabB.remoteSessionId = replacement === "remote" ? "scope-b" : tabA.remoteSessionId;
    bindRemoteWorkspaceIdentity(tabA.workspaceIdentity, "scope-a");
    if (replacement === "workspace") bindRemoteWorkspaceIdentity(tabB.workspaceIdentity, "scope-a");
  }
  const indexA = join(dir, "store-a", taskA, "index.json");
  const indexB = join(dir, replacement === "service" ? "store-b" : "store-a", taskB, "index.json");
  const beforeA = await readFile(indexA), beforeB = await readFile(indexB);
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let current: ReturnType<typeof useFileArtifact> | undefined;
  let replacing = false;
  const replacementRenders: Array<ReturnType<typeof useFileArtifact>["state"]> = [];
  function Probe({ tab }: { tab: typeof tabA }) {
    current = useFileArtifact(tab, { kind: "file", path: canonicalFile, title: "Prototype" }, false, { live: false });
    if (replacing) replacementRenders.push(current.state);
    return h("output", null, current.state.entryText ?? current.state.error ?? "loading");
  }
  const render = async (tab: typeof tabA, services: typeof servicesA) => {
    await act(async () => root.render(h(PlatformProvider, { platform, children: null },
      h(ServiceProvider, { services, children: null }, h(TabStoreProvider, null, h(Probe, { tab }))))));
  };
  const settle = async () => { await act(async () => new Promise((resolve) => setTimeout(resolve, 10))); };
  const waitFor = async (read: () => boolean, label: string) => {
    for (let i = 0; i < 200; i++) { if (read()) return; await settle(); }
    assert.fail(`Timed out: ${label}`);
  };
  try {
    await render(tabA, servicesA);
    await waitFor(() => Boolean(current?.state.mountUrl), "owning A version loaded");
    assert.equal(current!.state.content!.versionHash, a.latestVersionHash);
    const readCount = calls.filter((call) => call.method === "readVersion").length;
    holdNextLookup = true;
    replacing = true;
    if (replacement === "resolved-remote") {
      // Only the registry's resolved attachment changes: tab metadata and service proxy stay equal.
      await act(async () => bindRemoteWorkspaceIdentity(tabA.workspaceIdentity!, "scope-b"));
    } else await render(tabB, servicesB);
    assert.equal(calls.filter((call) => call.method === "readVersion").length, readCount,
      "replacement may not read any version before its own metadata selects it");
    assert.ok(replacementRenders.length > 0);
    for (const state of replacementRenders) {
      assert.equal(state.summary, null, "replacement render immediately hides old summary");
      assert.equal(state.content, null); assert.equal(state.mountUrl, null); assert.equal(state.entryText, null);
    }
    await waitFor(() => lookupHeld, "replacement metadata held");
    releaseLookup!();
    await waitFor(() => Boolean(current?.state.mountUrl), "replacement owning version loaded");
    assert.equal(current!.state.summary!.artifactId, b.artifactId);
    assert.equal(current!.state.content!.versionHash, b.latestVersionHash);
    assert.equal(current!.state.entryText, replacement === "task" || replacement === "service"
      ? "<!doctype html><h1>Owner B</h1>" : "<!doctype html><h1>Owner A</h1>");
    assert.deepEqual(await readFile(indexA), beforeA);
    assert.deepEqual(await readFile(indexB), beforeB);
    assert.equal(thumbnailCalls, 0);
    assert.equal(calls.some((call) => ["captureVersion", "setThumbnail"].includes(call.method)), false);
  } finally {
    releaseLookup?.();
    await act(async () => root.unmount());
    if (remote) { unregisterRemoteWorkspaceSession("scope-a"); unregisterRemoteWorkspaceSession("scope-b"); }
    container.remove(); await rm(dir, { recursive: true, force: true });
  }
}

async function checkMountedFrames(role: string) {
  const { testDom } = await import("./domGlobals.js");
  testDom.window.history.replaceState(null, "", `/?windowRole=${role}`);
  Object.defineProperty(globalThis, "location", { configurable: true, value: testDom.window.location });
  const React = await import("react");
  // Node's source runner also encounters existing classic-JSX modules; product bundling is unchanged.
  Object.assign(globalThis, { React });
  const { act, createElement: h } = React;
  const { createRoot } = await import("react-dom/client");
  const { mkdir, mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { ProxyChannel } = await import("@orvlet/rpc");
  const { ServiceChannels } = await import("@orvlet/shared");
  const { createArtifactStore } = await import("../../services/src/artifacts/artifactStore.js");
  const { createFileService } = await import("../../services/src/file/fileService.js");
  const { createTaskWindowReadOnlyLeaseChannelServer } = await import("../../desktop/src/host/taskWindowReadOnlyLease.js");
  const { ArtifactMountStore } = await import("../../desktop/src/main/artifacts/artifactMountStore.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { DesignPrototypeFrame, DesignSlideDeck } = await import("../src/design-canvas/DesignCanvasFrames.js");
  const { isTaskWindow } = await import("../src/lib/desktopWindowRole.js");
  assert.equal(isTaskWindow(), role === "task");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-design-canvas-window-"));
  const project = join(dir, "project");
  await mkdir(project);
  const htmlPath = join(project, "prototype.html");
  const deckPath = join(project, "deck.slides.md");
  await writeFile(htmlPath, "<!doctype html><h1>Saved prototype</h1>");
  await writeFile(deckPath, "# Saved slide one\n\n---\n\n# Saved slide two\n");
  const taskId = "canvas-task";
  const owner = createArtifactStore({ rootDir: join(dir, "saved-artifacts") });
  const prototype = (await owner.captureVersion({ taskId, path: htmlPath })).artifact;
  const deck = (await owner.captureVersion({ taskId, path: deckPath })).artifact;
  // A different task's same-path capture must never become the child's selected version.
  await owner.captureVersion({ taskId: "other-task", path: htmlPath });
  const mounts = new ArtifactMountStore(join(dir, "main-cache"));
  await mounts.reset();
  type Call = { channel: string; method: string };
  const attempted: Call[] = [], dispatched: Call[] = [];
  let pauseSavedLookup = false, releaseSavedLookup: (() => void) | undefined;
  let savedLookupStarted: (() => void) | undefined;
  const channels = new Map<string, import("@orvlet/rpc").IServerChannel<string>>();
  const base: import("@orvlet/rpc").IChannelServer<string> = {
    registerChannel(name, channel) { channels.set(name, channel); },
  };
  const server = role === "task" ? createTaskWindowReadOnlyLeaseChannelServer(base) : base;
  for (const [name, service] of [
    [ServiceChannels.Artifacts, owner], [ServiceChannels.File, createFileService()],
  ] as const) {
    const original = ProxyChannel.fromService<string>(service);
    server.registerChannel(name, {
      listen: (ctx, event, args) => original.listen(ctx, event, args),
      async call(ctx, method, args, cancellation) {
        dispatched.push({ channel: name, method });
        if (pauseSavedLookup && name === ServiceChannels.Artifacts && method === "listArtifacts") {
          pauseSavedLookup = false;
          savedLookupStarted?.();
          await new Promise<void>((resolve) => { releaseSavedLookup = resolve; });
        }
        return original.call(ctx, method, args, cancellation);
      },
    });
  }
  const client = <T extends object>(name: string): T => ProxyChannel.toService<T>({
    call(method, args, cancellation) {
      attempted.push({ channel: name, method });
      return channels.get(name)!.call("fixture", method, args, cancellation);
    },
    listen(event, args) { return channels.get(name)!.listen("fixture", event, args); },
  });
  const artifactService = client<import("@orvlet/services").IArtifactService>(ServiceChannels.Artifacts);
  assert.equal((await artifactService.listArtifacts({ taskId })).length, 2);
  const mountedHashes: string[] = [];
  const platform = { artifacts: {
    async mount(request: import("@orvlet/shared/artifacts").ArtifactMountRequest) {
      mountedHashes.push(request.versionHash);
      return mounts.mount(request);
    },
    // No Chromium in JSDOM: thumbnail capture returns no image and qualifies no native behavior.
    captureThumbnail: async () => ({}),
  } } as unknown as import("@orvlet/shared").IPlatformService;
  const services = { artifactService,
    fileService: client<import("@orvlet/services").IFileService>(ServiceChannels.File),
  } as unknown as import("@orvlet/services").IServiceAccessor;
  const tab: import("../src/artifacts/artifactSidePaneTab.js").ArtifactSidePaneTab = {
    id: "canvas", type: "artifact", workspaceKey: project, workspacePath: project,
    taskId, target: { kind: "design-canvas", title: "Design canvas" },
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let unmounted = false;
  const settle = async () => { await act(async () => new Promise((resolve) => setTimeout(resolve, 25))); };
  const waitFor = async (read: () => boolean, label: string) => {
    for (let i = 0; i < 200; i++) { if (read()) return; await settle(); }
    assert.fail(`Timed out: ${label}`);
  };
  try {
    await act(async () => root.render(h(PlatformProvider, { platform, children: null },
      h(ServiceProvider, { services, children: null }, h(TabStoreProvider, null,
        h(OrvletIntlProvider, null, h(TooltipProvider, null,
          h("div", null,
            h(DesignPrototypeFrame, { tab, artifact: prototype,
              device: { id: "desktop", label: "Desktop", width: 1280, height: 800 }, zoom: .4, isVisible: true }),
            h(DesignSlideDeck, { tab, artifact: deck, zoom: .4, isVisible: true, onPresent() {} }))
        ))))
    )));
    await waitFor(() => Boolean(container.querySelector('webview[src^="orvlet-artifact://"]'))
      && container.querySelectorAll('[data-testid="design-slide"]').length === 2, "real saved frames");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="design-deck-present"]')!.disabled, false);
    assert.equal(mountedHashes[0], prototype.latestVersionHash);
    assert.ok(dispatched.some((call) => call.method === "readVersion"));
    if (role === "main") {
      assert.ok(dispatched.filter((call) => call.method === "captureVersion").length >= 2,
        "interactive owner capture behavior is preserved");
      return;
    }
    const indexPath = join(dir, "saved-artifacts", taskId, "index.json");
    const before = await readFile(indexPath);
    assert.equal(attempted.some((call) => ["captureVersion", "setThumbnail"].includes(call.method)), false);
    assert.deepEqual(await readFile(indexPath), before, "viewer rendering never writes the owner's saved index");
    // A workspace edit alone is not a saved version. The child must continue displaying its owner capture.
    await writeFile(htmlPath, "<!doctype html><h1>Updated owner prototype</h1>");
    await settle();
    assert.equal(mountedHashes.at(-1), prototype.latestVersionHash);
    const update = await owner.captureVersion({ taskId, path: htmlPath });
    await writeFile(deckPath, "# Updated owner slide\n");
    await owner.captureVersion({ taskId, path: deckPath });
    const saved = await readFile(indexPath);
    await waitFor(() => mountedHashes.includes(update.version.hash)
      && container.querySelectorAll('[data-testid="design-slide"]').length === 1, "owner-captured latest metadata");
    assert.deepEqual(await readFile(indexPath), saved, "following owner updates adds no child writes");
    assert.equal(attempted.some((call) => ["captureVersion", "setThumbnail"].includes(call.method)), false);
    assert.equal(container.querySelector('webview')!.getAttribute("partition"), "persist:orvlet-artifacts");
    // Delay a genuine owning-service metadata reply until after unmount; no later mount/read may start.
    const waiting = new Promise<void>((resolve) => { savedLookupStarted = resolve; });
    pauseSavedLookup = true;
    await act(async () => {
      await Promise.race([waiting, new Promise((_, reject) => setTimeout(() => reject(new Error("saved poll did not start")), 4_000))]);
    });
    await act(async () => root.unmount()); unmounted = true;
    const readCount = dispatched.filter((call) => call.method === "readVersion").length;
    const mountCount = mountedHashes.length;
    const callCount = attempted.length;
    releaseSavedLookup?.();
    await settle(); await settle();
    assert.equal(dispatched.filter((call) => call.method === "readVersion").length, readCount);
    assert.equal(mountedHashes.length, mountCount);
    // A complete extra real poll interval proves teardown cleared all frame timers.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 3_100)));
    assert.equal(attempted.length, callCount);
  } finally {
    releaseSavedLookup?.();
    if (!unmounted) await act(async () => root.unmount());
    container.remove();
    await rm(dir, { recursive: true, force: true });
  }
}
