// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRuntime } from "@orvlet/core";
import type { McpServerConfig } from "@orvlet/contracts";
import type { AppConstructionAccessors } from "../src/app/app-construction-accessors.js";
import { createDesktopCatalogs } from "../src/app/desktop-catalogs.js";

async function eventually(check: () => boolean) {
  const deadline = Date.now() + 4_000;
  while (!check() && Date.now() < deadline) await delay(25);
  assert.ok(check(), "The desktop app did not adopt the watched configuration");
}

test("desktop catalogs keep managed and project gates on reload and release both subscriptions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-catalogs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const userConfigPath = join(root, "home", ".orvlet", "cli", "config.json");
  const home = join(root, "home");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(workspace, ".orvlet", "skills"), { recursive: true });
  await mkdir(join(workspace, ".git"), { recursive: true });
  const server = (command: string) => ({ type: "stdio", command });
  const setCommand = (command: string) => writeFile(userConfigPath, JSON.stringify({
    mcp: { servers: { docs: server(command), blocked: server("managed-denied") } },
  }));
  await setCommand("initial");
  await writeFile(join(workspace, ".orvlet", "config.json"), JSON.stringify({
    mcp: { servers: { project: server("requires-project-approval") } },
  }));

  const runtimeConfig = {
    presentationSurface: "orvlet_desktop", taskType: "interactive", mcp: { asyncStartup: true, enabled: true },
  };
  const options = { runtimeConfig, env: { HOME: home }, userConfigPath };
  const ports = {
    cliStorageRoot: () => join(root, "cli"),
    workingDirectory: () => workspace,
    logger: () => ({ debug() {}, warn() {} }),
    runtimeConfig: () => runtimeConfig,
    options: () => options,
    pluginOutcome: () => ({ skillRoots: [] }),
    configResult: () => ({ config: { features: { skill: true }, skills: { enabled: true } } }),
    builtInMcpServers: () => ({}),
    managedRequirementsState: () => ({ requirements: { mcpServerAllowlist: ["docs", "project"] } }),
    mcpPort: () => ({}),
  } as unknown as AppConstructionAccessors;
  const catalogs = await createDesktopCatalogs(ports);
  assert.ok(catalogs?.skills);
  t.after(() => catalogs.close());
  const second = await createDesktopCatalogs(ports);
  assert.ok(second?.skills);
  assert.equal(second.skills.currentCatalog(), catalogs.skills.currentCatalog(), "One shared snapshot for identical sessions");
  second.close();
  const snapshots: Record<string, McpServerConfig>[] = [];
  let gateBlocked = false;
  const runtime = {
    async reconcileDesktopMcpServers(next: Record<string, McpServerConfig>) { snapshots.push(next); },
  } as unknown as AgentRuntime;
  catalogs.observeMcp(runtime, undefined, (_servers, gate) => { gateBlocked = gate.blocked.has("project"); });
  await eventually(() => snapshots.length === 1);
  assert.deepEqual(Object.keys(snapshots[0]!), ["docs"]);
  assert.ok(gateBlocked);
  await setCommand("replacement");
  await eventually(() => snapshots.length === 2);
  assert.deepEqual(Object.keys(snapshots[1]!), ["docs"]);
  assert.equal((snapshots[1]!.docs as { command: string }).command, "replacement");

  const skill = join(workspace, ".orvlet", "skills", "delta");
  await mkdir(skill);
  await writeFile(join(skill, "SKILL.md"), "---\nname: delta\ndescription: Newly added\n---\nRead only.");
  await eventually(() => catalogs.skills!.currentCatalog().skills.some((entry) => entry.name === "delta"));
  catalogs.close();
  catalogs.close();
  await setCommand("closed");
  await delay(400);
  assert.equal(snapshots.length, 2);
});

test("desktop watchers do not start in restricted, safe or headless sessions", async () => {
  for (const [options, runtimeConfig] of [
    [{ restricted: true }, { taskType: "interactive", presentationSurface: "orvlet_desktop" }],
    [{ safeMode: true }, { taskType: "interactive", presentationSurface: "orvlet_desktop" }],
    [{}, { taskType: "headless", presentationSurface: "orvlet_desktop" }],
    [{}, { taskType: "interactive", presentationSurface: "terminal" }],
  ]) {
    const ports = { options: () => options, runtimeConfig: () => runtimeConfig } as unknown as AppConstructionAccessors;
    assert.equal(await createDesktopCatalogs(ports), undefined);
  }
});
