import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import {
  buildRemoteWorkspaceIdentity,
  type IPlatformService,
  type RemoteTarget,
  type SkillScope,
  type SkillsListResult,
  type SkillSummary,
} from "@orvlet/shared";
import type { CreateTaskOptions } from "../src/app-shell/types.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { registerRemoteWorkspaceSession, unregisterRemoteWorkspaceSession } from "../src/store/remoteWorkspaceSessionStore.js";

function creator(scope: SkillScope, enabled = true): SkillSummary {
  return {
    id: `orvlet:${scope}:creator`, name: "skill-creator", scope, enabled,
    description: "Create skills", body: "", path: `/discovered/${scope}/skill-creator/SKILL.md`,
  };
}

const list = (...skills: SkillSummary[]): SkillsListResult => ({
  skills, diagnostics: [], capability: { userScopeAvailable: true },
});

async function mountSkills(t: TestContext) {
  const assets = registerHooks({
    load(url, context, nextLoad) {
      if (/\.(?:png|svg|webp)$/u.test(url)) {
        return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => assets.deregister());
  const { SkillsSection } = await import("../src/settings/SkillsSection.js");
  const workspacePath = "/work/same";
  const requests: CreateTaskOptions[] = [];
  const catalogCalls: Array<{ workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }> = [];
  const localServices = {} as IServiceAccessor;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const sessionIds: string[] = [];
  t.after(async () => {
    await act(async () => root.unmount());
    for (const sessionId of sessionIds) unregisterRemoteWorkspaceSession(sessionId);
  });
  function host(
    hostname: string,
    discover: () => Promise<SkillsListResult>,
    initialize?: () => Promise<void>,
    workspaceCatalog?: () => Promise<SkillSummary[]>,
  ) {
    const remoteTarget: RemoteTarget = { kind: "ssh", host: hostname, username: "tester", port: 22 };
    const workspaceIdentity = buildRemoteWorkspaceIdentity(workspacePath, remoteTarget);
    const remoteSessionId = `session-${hostname}`;
    let installed: SkillSummary[] = [];
    const services = {
      skillsService: {
        list: async () => {
          const result = await discover();
          installed = result.skills;
          return result;
        },
      },
      orvletAgentService: {
        getSkillReferenceCatalog: async (params: (typeof catalogCalls)[number]) => {
          catalogCalls.push(params);
          const candidates = workspaceCatalog ? await workspaceCatalog() : installed;
          return {
            authority: "workspace",
            skills: candidates.filter((skill) => skill.enabled).map(({ id, name, description, path, scope }) =>
              ({ id, name, description, path, scope, enabled: true })),
          };
        },
      },
      pluginManagementService: {
        listPlugins: async () => {
          await initialize?.();
          return { plugins: [], diagnostics: [] };
        },
        getPluginsOverview: async () => ({ marketplaces: [], availablePlugins: [], installedPlugins: [], diagnostics: [] }),
      },
    } as unknown as IServiceAccessor;
    sessionIds.push(remoteSessionId);
    registerRemoteWorkspaceSession({ sessionId: remoteSessionId, services });
    return { workspacePath, workspaceIdentity, remoteSessionId, remoteTarget };
  }
  async function render(target: ReturnType<typeof host>, scopeFilter: "workspace" | "user") {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={localServices}>
            <TabStoreProvider>
              <SkillsSection {...target} scopeFilter={scopeFilter} searchQuery="" onCreateTask={(request) => {
                assert.ok(request && typeof request === "object");
                requests.push(request);
              }} />
            </TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
  }
  const button = () => testDom.window.document.querySelector<HTMLButtonElement>('button[aria-label="New skill"]');
  async function openDraft(target: ReturnType<typeof host>, scope: "workspace" | "user", expectedCreator?: SkillSummary) {
    const action = button();
    assert.ok(action && !action.disabled);
    const before = requests.length;
    const previousCatalogCalls = catalogCalls.length;
    await act(async () => action.click());
    assert.equal(requests.length, before + 1);
    assert.equal(catalogCalls.length, previousCatalogCalls + 1);
    assert.deepEqual(catalogCalls.at(-1), {
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      remoteSessionId: target.remoteSessionId,
    });
    const draft = requests[before]!;
    assert.deepEqual(draft.targetWorkspace, target);
    assert.equal(draft.submitInitialPrompt, undefined);
    assert.match(draft.initialPrompt!, scope === "workspace" ? /project skill under \.orvlet\/skills/u : /personal skill under ~\/\.orvlet\/skills/u);
    if (expectedCreator) {
      const markdown = `[$skill-creator](${expectedCreator.path})`;
      assert.equal(draft.initialPromptMention?.data?.path, expectedCreator.path);
      assert.equal(draft.initialPromptMention?.markdown, markdown);
      assert.ok(draft.initialPrompt!.startsWith(markdown + " "));
    } else {
      assert.equal(draft.initialPromptMention, undefined);
      assert.doesNotMatch(draft.initialPrompt!, /\$skill-creator|\/discovered\//u);
    }
  }
  return { host, render, button, openDraft, requests, catalogCalls, leave: () => act(async () => root.render(null)) };
}

test("New skill drafts use the selected scope, enabled creator and remote workspace even when paths coincide", async (t) => {
  const { host, render, button, openDraft } = await mountSkills(t);
  const overrides = host("override", async () => list(creator("user"), creator("plugin"), creator("workspace")));
  const bundled = host("bundled", async () => list(creator("user"), creator("plugin"), creator("workspace", false)));
  const disabled = host("disabled", async () => list(creator("plugin", false)));
  const empty = host("empty", async () => list());
  const pending = Promise.withResolvers<SkillsListResult>();
  const slow = host("slow", () => pending.promise);
  const failed = host("failed", async () => { throw new Error("Discovery failed"); });
  await render(overrides, "workspace");
  await openDraft(overrides, "workspace", creator("workspace"));
  await render(bundled, "user");
  await openDraft(bundled, "user", creator("plugin"));
  await render(slow, "workspace");
  assert.equal(button(), null);
  await render(failed, "user");
  await act(async () => pending.resolve(list(creator("workspace"))));
  assert.match(testDom.window.document.body.textContent ?? "", /Discovery failed/u);
  await openDraft(failed, "user");
  await render(disabled, "workspace");
  await openDraft(disabled, "workspace");
  await render(empty, "user");
  await openDraft(empty, "user");
});

test("New skill uses the draft catalog's exact path and falls back when the displayed creator is suppressed or unavailable", async (t) => {
  const { host, render, openDraft, catalogCalls } = await mountSkills(t);
  const installed = async () => list(creator("workspace"), creator("plugin"));
  const allowed = { ...creator("user"), path: "/effective/authoring/SKILL.md" };
  const replaced = host("policy-selected", installed, undefined, async () => [allowed]);
  const suppressed = host("policy-suppressed", installed, undefined, async () => []);
  const unavailable = host("catalog-unavailable", installed, undefined, async () => { throw new Error("Offline"); });
  await render(replaced, "workspace");
  assert.deepEqual(catalogCalls, []);
  await openDraft(replaced, "workspace", allowed);
  await render(suppressed, "workspace");
  assert.match(testDom.window.document.body.textContent ?? "", /skill-creator/u);
  await openDraft(suppressed, "workspace");
  await render(unavailable, "user");
  await openDraft(unavailable, "user");
});

test("a pending New skill action runs once and is discarded after a target, scope or screen change", async (t) => {
  const { host, render, button, leave, requests, catalogCalls } = await mountSkills(t);
  let result = Promise.withResolvers<SkillSummary[]>();
  const target = host("pending-catalog", async () => list(), undefined, () => result.promise);
  const other = host("other-catalog", async () => list());
  async function clickTwice() {
    const action = button();
    assert.ok(action && !action.disabled);
    const before = catalogCalls.length;
    await act(async () => { action.click(); action.click(); });
    assert.equal(catalogCalls.length, before + 1);
    assert.ok(action.disabled);
  }
  await render(target, "workspace");
  await clickTwice();
  await act(async () => result.resolve([creator("plugin")]));
  assert.equal(requests.length, 1);

  for (const change of ["target", "scope", "screen"]) {
    result = Promise.withResolvers<SkillSummary[]>();
    await render(target, "workspace");
    await clickTwice();
    if (change === "target") await render(other, "workspace");
    else if (change === "scope") await render(target, "user");
    else await leave();
    await act(async () => result.resolve([creator("workspace")]));
    assert.equal(requests.length, 1, change);
  }
});

test("first discovery waits for Guide seeding and a same-target refresh reuses that inventory", async (t) => {
  const { host, render, button, openDraft } = await mountSkills(t);
  const seed = Promise.withResolvers<void>();
  const calls: string[] = [];
  let seeded = false;
  const target = host("cold", async () => {
    calls.push("list skills");
    return seeded ? list(creator("plugin")) : list();
  }, async () => {
    calls.push("initialize");
    await seed.promise;
    seeded = true;
  });
  await render(target, "workspace");
  assert.deepEqual(calls, ["initialize"]);
  assert.equal(button(), null);
  await act(async () => seed.resolve());
  await openDraft(target, "workspace", creator("plugin"));
  const refresh = testDom.window.document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
  assert.ok(refresh);
  await act(async () => refresh.click());
  assert.deepEqual(calls, ["initialize", "list skills", "list skills"]);
});

test("switching during initialization skips discovery on the old host and catalog failure preserves direct skills", async (t) => {
  const { host, render, button, openDraft } = await mountSkills(t);
  const oldInventory = Promise.withResolvers<void>();
  let staleReads = 0;
  const old = host("still-seeding", async () => {
    staleReads++;
    return list(creator("plugin"));
  }, () => oldInventory.promise);
  const next = host("catalog-failure", async () => list(creator("user")), async () => {
    throw new Error("Catalog unavailable");
  });
  await render(old, "workspace");
  assert.equal(button(), null);
  await render(next, "user");
  await openDraft(next, "user", creator("user"));
  await act(async () => oldInventory.resolve());
  assert.equal(staleReads, 0);
  await openDraft(next, "user", creator("user"));
});
