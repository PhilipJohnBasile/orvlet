import assert from "node:assert/strict";
import test, { after } from "node:test";
import { act, createElement, StrictMode } from "react";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor, ISettingService } from "@orvlet/services";
import { testDom } from "./domGlobals.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SharedBrowserProfileGroup } from "../src/settings/SharedBrowserProfileGroup.js";

after(() => testDom.window.close());

const remoteA = "ssh:alpha:/work/project";
const remoteB = "ssh:beta:/work/project";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((done, refuse) => { resolve = done; reject = refuse; });
  return { promise, resolve, reject };
}

function settingsOwner(projects: string[] = []) {
  let settings: AppSettings = { recentProjects: [], locale: "en-US", embeddedBrowserSharedProfileProjects: [...projects] };
  const updates: Array<{ patch: Partial<AppSettings>; result: ReturnType<typeof deferred<void>> }> = [];
  const service: Pick<ISettingService, "get" | "update"> = {
    async get() { return structuredClone(settings); },
    async update(patch) {
      const result = deferred<void>();
      updates.push({ patch: structuredClone(patch), result });
      await result.promise;
      settings = { ...settings, ...patch };
    },
  };
  return { service: service as ISettingService, updates,
    get projects() { return settings.embeddedBrowserSharedProfileProjects; } };
}

async function mount(source: ReturnType<typeof settingsOwner>, projectKey: string | null, strict = false) {
  const { createRoot } = await import("react-dom/client");
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const synced: Array<Partial<AppSettings>> = [];
  const platform = { syncAppSettings: (patch: Partial<AppSettings>) => synced.push(structuredClone(patch)) } as unknown as IPlatformService;
  async function replace(nextSource: ReturnType<typeof settingsOwner>, nextProject: string | null) {
    const services = { settingService: nextSource.service } as IServiceAccessor;
    const group = createElement(SharedBrowserProfileGroup, { projectKey: nextProject });
    const localized = createElement(OrvletIntlProvider, { children: group });
    const bridged = createElement(PlatformProvider, { platform, children: localized });
    const content = createElement(ServiceProvider, { services, children: bridged });
    await act(async () => root.render(strict ? createElement(StrictMode, null, content) : content));
  }
  await replace(source, projectKey);
  return {
    replace, synced,
    get text() { return container.textContent ?? ""; },
    get failed() { return this.text.includes("The setting couldn't be saved."); },
    get toggle() { return container.querySelector('[data-testid="settings-browser-shared-profile"]') as HTMLButtonElement | null; },
    async click() {
      const toggle = this.toggle;
      assert.ok(toggle);
      assert.equal(toggle.disabled, false);
      await act(async () => toggle.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    },
    async success(currentSource: ReturnType<typeof settingsOwner>, index: number) {
      await act(async () => currentSource.updates[index]!.result.resolve());
    },
    async failure(currentSource: ReturnType<typeof settingsOwner>, index: number) {
      await act(async () => currentSource.updates[index]!.result.reject(new Error("Fixture update refused")));
    },
    async close() { await act(async () => root.unmount()); container.remove(); },
  };
}

test("a delayed project A rejection cannot display an error in same-path remote project B", async () => {
  const source = settingsOwner(["ssh:other:/work/project"]);
  const view = await mount(source, remoteA);
  try {
    await view.click();
    assert.deepEqual(source.updates[0]!.patch, { embeddedBrowserSharedProfileProjects: ["ssh:other:/work/project", remoteA] });
    await view.replace(source, remoteB);
    await view.failure(source, 0);
    assert.equal(view.failed, false);
    assert.ok(view.text.includes(remoteB));
    assert.equal(source.updates.length, 1, "switching projects neither retries nor opts in B");
    assert.deepEqual(view.synced, [], "failed write is never synced");
  } finally { await view.close(); }
});

test("an already displayed error is hidden on project switch and is not restored on return", async () => {
  const source = settingsOwner();
  const view = await mount(source, remoteA);
  try {
    await view.click();
    await view.failure(source, 0);
    assert.equal(view.failed, true, "the current project's real failure remains visible");
    await view.replace(source, remoteB);
    assert.equal(view.failed, false);
    assert.ok(view.text.includes(remoteB));
    await view.replace(source, remoteA);
    assert.equal(view.failed, false);
  } finally { await view.close(); }
});

test("a pending old settings-service rejection cannot display in the replacement service", async () => {
  const previous = settingsOwner(), current = settingsOwner();
  const view = await mount(previous, remoteA);
  try {
    await view.click();
    await view.replace(current, remoteA);
    await view.failure(previous, 0);
    assert.equal(view.failed, false);
    assert.ok(view.text.includes(remoteA));
    assert.equal(previous.updates.length, 1);
    assert.equal(current.updates.length, 0);
  } finally { await view.close(); }
});

test("service replacement hides persisted error and returning to that service starts fresh feedback", async () => {
  const previous = settingsOwner(), current = settingsOwner();
  const view = await mount(previous, remoteA);
  try {
    await view.click();
    await view.failure(previous, 0);
    assert.equal(view.failed, true);
    await view.replace(current, remoteA);
    assert.equal(view.failed, false);
    await view.replace(previous, remoteA);
    assert.equal(view.failed, false);
  } finally { await view.close(); }
});

test("an older rejection cannot overwrite a newer successful explicit action for the same owner", async () => {
  const source = settingsOwner();
  const view = await mount(source, remoteA);
  try {
    await view.click();
    await view.click();
    assert.equal(source.updates.length, 2, "both explicit actions retain their admitted writes");
    await view.success(source, 1);
    assert.equal(view.toggle?.getAttribute("aria-checked"), "true");
    await view.failure(source, 0);
    assert.equal(view.failed, false);
    assert.deepEqual(source.projects, [remoteA]);
    assert.deepEqual(view.synced, [{ embeddedBrowserSharedProfileProjects: [remoteA] }]);
  } finally { await view.close(); }
});

test("an older rejection stays hidden while the latest action is pending, whose failure still reports", async () => {
  const source = settingsOwner();
  const view = await mount(source, remoteA);
  try {
    await view.click();
    await view.click();
    await view.failure(source, 0);
    assert.equal(view.failed, false);
    await view.failure(source, 1);
    assert.equal(view.failed, true);
    assert.equal(source.updates.length, 2);
  } finally { await view.close(); }
});

test("project removal fences a pending rejection and return does not revive its failure", async () => {
  const source = settingsOwner();
  const view = await mount(source, remoteA);
  try {
    await view.click();
    await view.replace(source, null);
    assert.equal(view.toggle, null);
    await view.failure(source, 0);
    await view.replace(source, remoteA);
    assert.equal(view.failed, false);
    assert.equal(source.updates.length, 1);
  } finally { await view.close(); }
});

test("unmount under StrictMode fences old feedback without cancelling the service's admitted update", async () => {
  const source = settingsOwner();
  const oldView = await mount(source, remoteA, true);
  await oldView.click();
  await oldView.close();
  const newView = await mount(source, remoteB, true);
  try {
    await newView.success(source, 0);
    assert.deepEqual(source.projects, [remoteA], "the old explicit write still completes in its original service");
    assert.equal(newView.failed, false);
    assert.equal(newView.toggle?.getAttribute("aria-checked"), "false");
    assert.equal(source.updates.length, 1);
    assert.deepEqual(oldView.synced, [{ embeddedBrowserSharedProfileProjects: [remoteA] }]);
  } finally { await newView.close(); }
});

test("an admitted old-service success still writes and syncs its original patch after owner replacement", async () => {
  const previous = settingsOwner(), current = settingsOwner(["/work/unrelated"]);
  const view = await mount(previous, remoteA);
  try {
    await view.click();
    await view.replace(current, remoteB);
    await view.success(previous, 0);
    assert.deepEqual(previous.projects, [remoteA]);
    assert.deepEqual(current.projects, ["/work/unrelated"]);
    assert.equal(current.updates.length, 0);
    assert.equal(view.toggle?.getAttribute("aria-checked"), "false");
    assert.equal(view.failed, false);
    assert.deepEqual(view.synced, [{ embeddedBrowserSharedProfileProjects: [remoteA] }]);
  } finally { await view.close(); }
});

test("a rejection after unmount cannot report in a new same-project component", async () => {
  const source = settingsOwner();
  const oldView = await mount(source, remoteA, true);
  await oldView.click();
  await oldView.close();
  const newView = await mount(source, remoteA, true);
  try {
    await newView.failure(source, 0);
    assert.equal(newView.failed, false);
    assert.equal(source.updates.length, 1);
    assert.deepEqual(newView.synced, []);
  } finally { await newView.close(); }
});

test("trim-equivalent project keys keep current failure ownership", async () => {
  const source = settingsOwner();
  const view = await mount(source, `  ${remoteA}  `);
  try {
    await view.click();
    await view.replace(source, remoteA);
    await view.failure(source, 0);
    assert.equal(view.failed, true);
    assert.deepEqual(source.updates[0]!.patch, { embeddedBrowserSharedProfileProjects: [remoteA] });
  } finally { await view.close(); }
});

test("only explicit toggles change the canonical project key and preserve unrelated stored identities", async () => {
  const source = settingsOwner([remoteB]);
  const view = await mount(source, "/work/project");
  try {
    assert.equal(source.updates.length, 0);
    assert.equal(view.toggle?.getAttribute("aria-checked"), "false");
    await view.click();
    await view.success(source, 0);
    assert.deepEqual(source.projects, [remoteB, "/work/project"]);
    await view.click();
    await view.success(source, 1);
    assert.deepEqual(source.projects, [remoteB]);
    assert.equal(view.failed, false);
    assert.equal(view.toggle?.getAttribute("aria-checked"), "false");
    assert.equal(source.updates.length, 2);
  } finally { await view.close(); }
});
