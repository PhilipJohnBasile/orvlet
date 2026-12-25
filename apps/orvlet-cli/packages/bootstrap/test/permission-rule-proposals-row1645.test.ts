// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/permission-rule-proposals-row1645.test.ts
// (loads the built @orvlet/core: build it first after changes).
// specs/tool-approvals.md "Suggested rules from your history" (ledger row 1645): a real app, a real
// SQLite session store and a scripted loopback model in an isolated home. A project ask rule makes
// every shell command ask; the user (a broker that answers Allow) approves repeated read-only,
// writing and network commands. `permissions/rules/propose` then lists the repeated read-only
// commands with counts as exact allow rules, never the writing or network ones, adds reviewer notes
// (the repository from the project's Git config, without credentials), and saves nothing; saving one
// accepted rule stores exactly that rule, and saving none changes nothing.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { testCommandAgainstPermissionRules } from "@orvlet/core";
import type { PermissionBrokerPort, PermissionBrokerRequest } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { projectIdFromDirectory } from "../src/app/paths.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { proposeProjectPermissionRulesOp } from "../src/orvlet-protocol/permission-rule-proposals.ts";
import {
  getProjectPermissionRulesOp,
  updateProjectPermissionRulesOp,
} from "../src/orvlet-protocol/permission-rules.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const asked: PermissionBrokerRequest[] = [];

const allowAll: PermissionBrokerPort = {
  async requestPermission(request) {
    asked.push(request);
    return { decision: "allow", resolvedAt: new Date() };
  },
};

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  await writeFile(join(home.workspace, "notes.txt"), "a note\n");
  await mkdir(join(home.workspace, ".git"), { recursive: true });
  await writeFile(
    join(home.workspace, ".git", "config"),
    '[remote "origin"]\n\turl = https://someone:s3cret-token@git.example.test/team/project.git\n',
  );
  // Every shell command asks in this project, so each run below is an approved prompt.
  await store.saveProjectPermission({
    projectID: projectIdFromDirectory(home.workspace),
    permission: { version: 1, allow: [], ask: [{ toolName: "Bash" }], deny: [] } as never,
  });
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function bash(id: string, command: string): ModelStep {
  return { toolCall: { id, name: "Bash", arguments: { command, description: "Run it" } } };
}

const context = () => ({ deps: { sessionStore: store } }) as never;
const workspace = () => ({ workspace: { workspacePath: home.workspace, workspaceKey: home.workspace } });

test("proposals list repeated read-only commands, never writes or network, and save nothing", { timeout: 120_000 }, async () => {
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: allowAll,
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
  try {
    model.script.push(
      bash("c1", "cat notes.txt"),
      bash("c2", "cat notes.txt"),
      bash("c3", "cat notes.txt"),
      bash("c4", "ls"),
      bash("c5", "ls"),
      bash("c6", "touch made.txt"),
      bash("c7", "touch made.txt"),
      bash("c8", "curl --version"),
      bash("c9", "curl --version"),
      bash("c10", "wc -l notes.txt"),
      { text: ["Done."] },
    );
    await app.submitPrompt({ text: "Look around." });
  } finally {
    await app.close();
  }
  assert.ok(asked.filter((request) => request.toolName === "Bash").length >= 10, "every command asked");
  const before = await getProjectPermissionRulesOp(context(), workspace());
  const proposals = await proposeProjectPermissionRulesOp(context(), workspace());
  assert.deepEqual(
    proposals.rules.map((rule) => [rule.ruleContent, rule.count]),
    [
      ["cat notes.txt", 3],
      ["ls", 2],
    ],
    "repeated read-only commands, ranked by count; a single run is not proposed",
  );
  const notProposed = Object.fromEntries(proposals.notProposed.map((entry) => [entry.summary, entry.why]));
  assert.equal(notProposed["touch made.txt"], "writes_or_unknown");
  assert.equal(notProposed["curl --version"], "network");
  assert.ok(proposals.notes.some((note) => note.includes("git.example.test/team/project.git")), JSON.stringify(proposals.notes));
  assert.ok(proposals.notes.every((note) => !note.includes("s3cret-token") && !note.includes("someone")), "no credentials");
  assert.equal(proposals.scannedSessions >= 1, true);
  const after = await getProjectPermissionRulesOp(context(), workspace());
  assert.equal(after.digest, before.digest, "proposing saves nothing");
});

test("saving one accepted rule stores exactly that rule; the exact rule never covers more", async () => {
  const current = await getProjectPermissionRulesOp(context(), workspace());
  const saved = await updateProjectPermissionRulesOp(context(), {
    ...workspace(),
    rules: {
      ...current.rules,
      allow: [...current.rules.allow, { toolName: "Bash", ruleContent: "ls", reason: "Read-only; you approved it 2 times" }],
      ask: [],
    },
    expectedDigest: current.digest,
  });
  assert.equal(saved.ok, true);
  const ruleset = await store.getProjectPermission(projectIdFromDirectory(home.workspace));
  assert.equal(testCommandAgainstPermissionRules("ls", ruleset).behavior, "allow");
  assert.notEqual(testCommandAgainstPermissionRules("ls; rm -rf notes.txt", ruleset).behavior, "allow");
  assert.notEqual(testCommandAgainstPermissionRules("cat notes.txt", ruleset).behavior, "allow", "a rejected proposal was not saved");
});
