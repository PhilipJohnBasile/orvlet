import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ISkillsService, IMcpSyncService } from "@orvlet/services";
import type { SkillMcpDependencySnapshot, SkillMcpDependencyInstallResult } from "@orvlet/shared";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const snapshot: SkillMcpDependencySnapshot = {
  skillId: "skill",
  skillName: "Fixture",
  skillPath: "/same/skill/SKILL.md",
  fingerprint: "a".repeat(64),
  dependencies: [
    {
      id: "mcp-0",
      name: "fixture",
      description: "Test",
      config: { type: "stdio", command: "node", args: ["path with spaces", ""] },
    },
  ],
};
async function harness() {
  const root = createRoot(document.getElementById("root")!);
  return {
    root,
    async dispose() {
      await act(async () => root.unmount());
    },
  };
}

test("dependency hook fences same-path identities, duplicate clicks, stale callbacks and unmount", async () => {
  const env = await harness();
  const { useSkillMcpDependencies } = await import("../src/settings/useSkillMcpDependencies.js");
  const first = deferred<SkillMcpDependencySnapshot>(),
    second = deferred<SkillMcpDependencySnapshot>();
  const installation = deferred<SkillMcpDependencyInstallResult>();
  const calls: string[] = [];
  const skillsService = {
    getMcpDependencies: (input: { workspaceIdentity: string }) =>
      input.workspaceIdentity === "remote:first" ? first.promise : second.promise,
  } as unknown as ISkillsService;
  const mcpSyncService = {
    loadMcpFromUserDirectory: async () => ({ servers: [] }),
    installSkillMcpDependency: (input: { workspaceIdentity: string }) => {
      calls.push(input.workspaceIdentity);
      return installation.promise;
    },
  } as unknown as IMcpSyncService;
  let hook!: ReturnType<typeof useSkillMcpDependencies>;
  function Probe({ identity }: { identity: string }) {
    hook = useSkillMcpDependencies({
      workspacePath: "/same",
      workspaceIdentity: identity,
      skillId: "skill",
      skillsService,
      mcpSyncService,
      rpcReady: true,
    });
    return null;
  }
  const render = (identity: string) =>
    act(async () =>
      env.root.render(createElement(StrictMode, null, createElement(Probe, { identity }))),
    );
  try {
    await render("remote:first");
    await render("remote:second");
    await act(async () => first.resolve(snapshot));
    assert.equal(hook.data, null);
    await act(async () => second.resolve(snapshot));
    assert.equal(hook.data?.skillId, "skill");
    assert.equal(hook.loading, false);
    const stale = hook.install;
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = hook.install("mcp-0", snapshot.fingerprint, "workspace");
      assert.equal(await hook.install("mcp-0", snapshot.fingerprint, "workspace"), false);
    });
    assert.deepEqual(calls, ["remote:second"]);
    await render("remote:first");
    await act(async () => {
      installation.resolve({
        name: "fixture",
        scope: "workspace",
        enabled: false,
        configPath: "/same/.orvlet/config.json",
      });
      assert.equal(await pending, false);
    });
    assert.equal(hook.success, "");
    await act(async () => {
      assert.equal(await stale("mcp-0", snapshot.fingerprint, "workspace"), false);
    });
    assert.deepEqual(calls, ["remote:second"]);
    await act(async () => env.root.unmount());
    assert.equal(await hook.install("mcp-0", snapshot.fingerprint, "workspace"), false);
  } finally {
    await env.dispose();
  }
});

test("review preserves literal argv, cancel never writes, failed persistence remains visible", async () => {
  const env = await harness();
  const { SkillMcpDependencies } = await import("../src/settings/SkillMcpDependencies.js");
  let writes = 0;
  const skillsService = { getMcpDependencies: async () => snapshot } as unknown as ISkillsService;
  const mcpSyncService = {
    loadMcpFromUserDirectory: async () => ({ servers: [] }),
    installSkillMcpDependency: async () => {
      writes++;
      throw new Error("Disk write refused");
    },
  } as unknown as IMcpSyncService;
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    );
    assert.ok(button, label);
    await act(async () => button.click());
  };
  try {
    await act(async () =>
      env.root.render(
        createElement(SkillMcpDependencies, {
          workspacePath: "/same",
          skillId: "skill",
          rpcReady: true,
          skillsService,
          mcpSyncService,
          onManage: () => {},
        }),
      ),
    );
    await click("Review fixture");
    assert.match(document.querySelector("pre")!.textContent!, /"path with spaces",\s+""/);
    await click("Cancel dependency review");
    assert.equal(writes, 0);
    await click("Review fixture");
    await click("Install disabled");
    assert.equal(writes, 1);
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /Disk write refused/);
    assert.ok(document.querySelector('[data-testid="skill-mcp-review"]'));
    assert.equal(document.querySelector('[role="status"]'), null);
  } finally {
    await env.dispose();
  }
});

test("durable installation is reported truthfully when reloading its projection fails", async () => {
  const env = await harness();
  const { useSkillMcpDependencies } = await import("../src/settings/useSkillMcpDependencies.js");
  let reads = 0;
  const skillsService = { getMcpDependencies: async () => snapshot } as unknown as ISkillsService;
  const mcpSyncService = {
    loadMcpFromUserDirectory: async () => {
      if (++reads > 1) throw new Error("Reload unavailable");
      return { servers: [] };
    },
    installSkillMcpDependency: async () => ({
      name: "fixture",
      scope: "workspace",
      enabled: false,
      configPath: "/same/.orvlet/config.json",
    }),
  } as unknown as IMcpSyncService;
  let hook!: ReturnType<typeof useSkillMcpDependencies>;
  function Probe() {
    hook = useSkillMcpDependencies({
      workspacePath: "/same",
      skillId: "skill",
      skillsService,
      mcpSyncService,
      rpcReady: true,
    });
    return null;
  }
  try {
    await act(async () => env.root.render(createElement(Probe)));
    await act(async () => {
      assert.equal(await hook.install("mcp-0", snapshot.fingerprint, "workspace"), true);
    });
    assert.match(hook.success, /was saved disabled/);
    assert.match(hook.error, /saved configuration could not be refreshed/);
    assert.equal(hook.installing, false);
    assert.deepEqual(hook.servers, [], "no configured projection is invented");
  } finally {
    await env.dispose();
  }
});
