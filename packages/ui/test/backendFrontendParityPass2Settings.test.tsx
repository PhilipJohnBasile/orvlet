import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ArtifactSummary } from "@orvlet/services";
import type { AppSettings, AppSettingsPatch, IPlatformService } from "@orvlet/shared";
import { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { EngineApiResearchSettings } from "../src/settings/EngineApiResearchSettings.js";
import { EngineLocalApiLimits } from "../src/settings/local-models/EngineLocalApiLimits.js";
import { MemoryFilePreview } from "../src/settings/MemoryFilePreview.js";
import { EncryptedModelVaults } from "../src/settings/model-library/EncryptedModelVaultsCard.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { ArtifactComparisonChoices } from "../src/artifacts/ArtifactSideBySidePicker.js";
import type { FileArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";

const body = () => document.body.textContent ?? "";
function button(name: string) {
  const found = [...document.querySelectorAll("button")].find((item) =>
    item.getAttribute("aria-label") === name || item.textContent?.trim() === name,
  );
  assert.ok(found, `Missing button: ${name}`);
  return found;
}
function input(label: string) {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  assert.ok(found);
  return found;
}
function type(element: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(element, text);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}
async function mount(t: { after: (cleanup: () => Promise<void>) => void }, render: ReactNode) {
  const root = createRoot(document.getElementById("root")!);
  t.after(() => act(async () => root.unmount()));
  await act(async () => root.render(render));
  return root;
}
function settingsFixture(initial: Partial<AppSettings>) {
  let stored = initial as AppSettings;
  const updates: AppSettingsPatch[] = [];
  const synced: AppSettingsPatch[] = [];
  let fail = false;
  const services = {
    settingService: {
      get: async () => stored,
      update: async (patch: AppSettingsPatch) => {
        updates.push(patch);
        if (fail) throw new Error("Store unavailable");
        stored = { ...stored, ...patch } as AppSettings;
      },
    },
  } as IServiceAccessor;
  const platform = { syncAppSettings: (patch: AppSettingsPatch) => synced.push(patch) } as IPlatformService;
  return {
    updates, synced, fail: () => { fail = true; },
    options: () => buildOrvletEngineOptions(stored, "/test/data", "/test"),
    wrap: (children: ReactNode) => <PlatformProvider platform={platform}><ServiceProvider services={services}>{children}</ServiceProvider></PlatformProvider>,
  };
}

test("background retention is saved through settings and reaches Engine options with exact seconds", async (t) => {
  const fixture = settingsFixture({});
  await mount(t, fixture.wrap(<EngineLocalApiLimits />));
  const field = input("Background response retention in seconds");
  assert.equal(field.value, "86400");
  await act(async () => type(field, "59"));
  assert.equal(button("Save").disabled, true);
  assert.equal(fixture.updates.length, 0);
  await act(async () => type(field, "604800"));
  await act(async () => button("Save").click());
  assert.deepEqual(fixture.updates, [{ orvletEngineBackgroundResponseTTLSeconds: 604800 }]);
  assert.deepEqual(fixture.synced, fixture.updates);
  assert.equal(fixture.options().backgroundResponseTTLSeconds, 604800);
  fixture.fail();
  await act(async () => type(field, "60"));
  await act(async () => button("Save").click());
  assert.match(body(), /Could not save background response retention/u);
  assert.equal(field.value, "60");
  assert.equal(fixture.options().backgroundResponseTTLSeconds, 604800);
});

test("API research uses an explicit SearXNG override independently of agent search", async (t) => {
  const fixture = settingsFixture({ webSearch: { backend: "brave" } });
  await mount(t, fixture.wrap(<EngineApiResearchSettings />));
  const toggle = button("Enable research for the local API");
  assert.equal(toggle.disabled, true);
  const field = input("Research SearXNG URL");
  await act(async () => type(field, "https://user:password@search.example.test"));
  assert.equal(button("Save URL").disabled, true);
  assert.equal(fixture.updates.length, 0);
  await act(async () => type(field, "https://search.example.test"));
  await act(async () => button("Save URL").click());
  assert.equal(toggle.disabled, false);
  assert.equal(fixture.options().apiResearch, undefined);
  await act(async () => toggle.click());
  assert.equal(fixture.options().apiResearch, true);
  assert.equal(fixture.options().researchProvider, "searxng");
  assert.equal(fixture.options().researchEndpoint, "https://search.example.test");
  await act(async () => type(field, ""));
  await act(async () => button("Save URL").click());
  assert.deepEqual(fixture.updates.at(-1), {
    orvletEngineApiResearch: false,
    orvletEngineApiResearchEndpoint: "",
    orvletEngineApiResearchProvider: "searxng",
  });
  assert.equal(toggle.getAttribute("aria-checked"), "false");
});

test("memory preview reads the exact catalog identity on demand and retries without rendering active content", async (t) => {
  const calls: { workspaceId: string; fileName: string }[] = [];
  const reply = Promise.withResolvers<{ content: string; updatedAt: number }>();
  const service = {
    readProjectMemoryFile: async (request: { workspaceId: string; fileName: string }) => {
      calls.push(request);
      if (calls.length === 1) return reply.promise;
      return { content: '<img src="https://example.test/private">', updatedAt: 1 };
    },
  };
  await mount(t, <MemoryFilePreview service={service} workspaceId="exact-project-id" fileName="MEMORY.md" />);
  assert.deepEqual(calls, []);
  await act(async () => button("Preview MEMORY.md").click());
  assert.match(body(), /Loading memory file/u);
  assert.deepEqual(calls, [{ workspaceId: "exact-project-id", fileName: "MEMORY.md" }]);
  await act(async () => reply.reject(new Error("The file changed while being read.")));
  assert.match(body(), /The file changed/u);
  await act(async () => button("Try again").click());
  assert.equal(document.querySelector("pre")?.textContent, '<img src="https://example.test/private">');
  assert.equal(document.querySelector("img"), null);
  assert.deepEqual(calls[1], calls[0]);
});

test("vault key rotation goes through the desktop platform only for a confirmed locked vault", async (t) => {
  const calls: string[] = [];
  const locked = { id: "selected", imagePath: "/tmp/selected.sparsebundle", state: "locked" as const };
  const mounted = { id: "other", imagePath: "/tmp/other.sparsebundle", state: "mounted" as const };
  const platform = {
    getEncryptedModelVaults: async () => ({ available: true, vaults: [locked, mounted] }),
    createEncryptedModelVault: async () => mounted,
    unlockEncryptedModelVault: async () => mounted,
    lockEncryptedModelVault: async () => locked,
    rotateEncryptedModelVault: async (id: string) => {
      calls.push(id);
      if (calls.length === 1) throw new Error("Authentication was cancelled.");
      return locked;
    },
  } as IPlatformService;
  await mount(t, <PlatformProvider platform={platform}><EncryptedModelVaults onLibraryChanged={async () => { assert.fail("rotation should not rescan the library"); }} onReveal={async () => {}} /></PlatformProvider>);
  t.after(() => useConfirmDialogStore.getState().settleConfirmation(false));
  assert.equal([...document.querySelectorAll("button")].filter((item) => item.textContent === "Rotate key…").length, 1);
  await act(async () => button("Rotate key…").click());
  assert.match(useConfirmDialogStore.getState().pendingRequest?.description ?? "", /selected\.sparsebundle/u);
  assert.deepEqual(calls, []);
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
  await act(async () => button("Rotate key…").click());
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.match(body(), /Authentication was cancelled/u);
  await act(async () => button("Rotate key…").click());
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.deepEqual(calls, ["selected", "selected"]);
  assert.match(body(), /Vault key rotated. The vault is locked/u);
});

test("artifact comparison reads the selected saved thumbnail and ignores a late reply for an old selection", async (t) => {
  const calls: string[] = [];
  const picks: FileArtifactTarget[] = [];
  const pending = Promise.withResolvers<{ pngBase64: string | null }>();
  const item = (id: string, starred: boolean, hasThumbnail: boolean): ArtifactSummary => ({
    artifactId: id, taskKey: "task-1", kind: "html", title: id, path: `/project/${id}.html`,
    starred, createdAt: 1, updatedAt: 1, latestVersionHash: "fixture", versionCount: 1,
    hasThumbnail, cdnCandidates: [], approvedCdnUrls: [],
  });
  const service = {
    listArtifacts: async ({ taskId }: { taskId: string }) => {
      assert.equal(taskId, "task-1");
      return [item("open", false, false), item("alternate", false, false), item("preferred", true, true)];
    },
    readThumbnail: async ({ taskId, artifactId }: { taskId: string; artifactId: string }) => {
      assert.equal(taskId, "task-1");
      calls.push(artifactId);
      return pending.promise;
    },
  };
  await mount(t, <ArtifactComparisonChoices service={service} taskId="task-1" currentPath="/project/open.html" onPick={(target) => picks.push(target)} />);
  const select = document.querySelector<HTMLButtonElement>("button[role='combobox']")!;
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  await act(async () =>
    select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  assert.deepEqual(
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent?.trim()),
    ["Choose an artifact", "★ preferred", "alternate"],
  );
  assert.deepEqual(calls, []);
  const choose = async (id: string) => {
    await act(async () =>
      select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === (id === "preferred" ? "★ preferred" : id),
    )!;
    await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
  };
  await choose("preferred");
  assert.deepEqual(calls, ["preferred"]);
  assert.match(body(), /Loading thumbnail/u);
  await choose("alternate");
  await act(async () => pending.resolve({ pngBase64: "iVBORw0KGgo=" }));
  assert.equal(document.querySelector("img"), null);
  assert.match(body(), /No saved thumbnail/u);
  await choose("preferred");
  assert.equal(document.querySelector("img")?.alt, "Saved preview of preferred");
  assert.deepEqual(picks, []);
  await act(async () => button("Open side by side").click());
  assert.deepEqual(picks, [{ kind: "file", path: "/project/preferred.html", title: "preferred" }]);
});
