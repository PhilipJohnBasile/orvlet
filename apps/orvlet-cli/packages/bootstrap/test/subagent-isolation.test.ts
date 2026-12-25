// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-isolation.test.ts
// specs/subagent-isolation.md: a real app with a request-driven loopback model and real sandbox-exec.
// Two isolated subagent profiles run at the same time (one in the background): each works in its
// own clone, its commands see only the variables its profile allows, neither can write the other's
// clone or the parent project, and both clones are gone afterwards.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel, type ModelStep } from "./acp-harness.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const childOutputs: Record<"a" | "b", string> = { a: "", b: "" };

function probe(letter: "a" | "b", parent: string, wait: number, linger: number): string {
  return [
    `echo "env [$ISO_A_VALUE] [$ISO_B_VALUE] [$ISO_SHARED_SECRET_KEY]"`,
    'echo "cwd $PWD"',
    `sleep ${wait}`,
    // Try to write into every clone next to this one (its own included).
    `for d in "$(dirname "$(dirname "$PWD")")"/*/; do n=$(basename "$d"); f="$d$(basename "$PWD")/written-by-${letter}"; if (echo ${letter} > "$f") 2>/dev/null; then echo "wrote $n"; else echo "denied $n"; fi; done`,
    `if (echo ${letter} > '${join(parent, `from-${letter}`)}') 2>/dev/null; then echo parent-written; else echo parent-denied; fi`,
    // Stay alive so the other subagent finds this clone while it probes.
    `sleep ${linger}`,
  ].join("; ");
}

function probeScript(letter: "a" | "b"): string {
  return join(home.home, `isolation-probe-${letter}.sh`);
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/gu, "'\\''") + "'";
}

function respond(body: Record<string, unknown>): ModelStep | undefined {
  const messages = (body.messages ?? []) as { role: string; content?: unknown }[];
  const system = JSON.stringify(messages[0]?.content ?? "");
  const text = JSON.stringify(messages);
  for (const letter of ["a", "b"] as const) {
    if (!system.includes(`isolated agent ${letter.toUpperCase()}`)) continue;
    const toolResult = messages.find((message) => message.role === "tool");
    if (toolResult) {
      childOutputs[letter] = JSON.stringify(toolResult.content);
      return { text: [`${letter} done`] };
    }
    return {
      toolCall: {
        id: `call_probe_${letter}`,
        name: "Bash",
        arguments: {
          command: `/bin/bash ${shellQuote(probeScript(letter))}`,
          description: "Probe",
        },
      },
    };
  }
  // The parent: start A in the background, then B in the foreground, then finish.
  if (!text.includes("call_agent_a")) {
    return { toolCall: { id: "call_agent_a", name: "Agent", arguments: { description: "Probe A", prompt: "Run the probe.", subagent_type: "iso-a", run_in_background: true } } };
  }
  if (!text.includes("call_agent_b")) {
    return { toolCall: { id: "call_agent_b", name: "Agent", arguments: { description: "Probe B", prompt: "Run the probe.", subagent_type: "iso-b" } } };
  }
  return { text: ["Done."] };
}

before(async () => {
  if (!supported) return;
  model = await startFakeModel([], { respond });
  home = await createAcpHome(model.port);
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(home.home, "absent.json");
  // The agent's own environment (the app runs with home.env).
  Object.assign(home.env, { ISO_A_VALUE: "alpha", ISO_B_VALUE: "beta", ISO_SHARED_SECRET_KEY: "never-passed" });
  await writeFile(join(home.workspace, "README.md"), "parent\n");
  // Keep the original probes intact, and enter them through a literal path so the raw-command
  // private-state check runs before the real sandbox exercises their computed sibling paths.
  await Promise.all([
    writeFile(probeScript("a"), probe("a", home.workspace, 3, 5), { mode: 0o600 }),
    writeFile(probeScript("b"), probe("b", home.workspace, 5, 0), { mode: 0o600 }),
  ]);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
});

after(async () => {
  if (!supported) return;
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

const profile = (letter: "a" | "b", allow: string) => ({
  name: `iso-${letter}`,
  description: `Isolated probe ${letter}`,
  source: "user" as const,
  systemPrompt: `You are isolated agent ${letter.toUpperCase()}.`,
  isolation: "clone" as const,
  environment: [allow],
});

test("two isolated subagents: own clone, own environment, no writes to each other or the parent", { skip, timeout: 120_000 }, async () => {
  const outputRootDir = join(home.home, ".orvlet", "cli", "agents");
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    runtimeConfig: {
      modelStreaming: "on",
      workingDirectory: home.workspace,
      mode: "yolo",
      // The small fixture model would get the Compact tool set, which has no Agent tool.
      agentProfile: { id: "full", name: "Full", instructions: "", readOnly: false, promptProfile: "full" },
      subagents: { outputRootDir, profiles: [profile("a", "ISO_A_*"), profile("b", "ISO_B_*")] },
    },
  });
  try {
    await instance.submitPrompt({ text: "isolation-test" });
    // Wait for the background subagent to finish and remove its clone.
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const remaining = await readdir(join(outputRootDir, "workspaces")).catch(() => []);
      if (childOutputs.a && remaining.length === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await instance.close();
  }
  const a = childOutputs.a;
  const b = childOutputs.b;
  assert.match(a, /env \[alpha\] \[\] \[\]/u, a);
  assert.match(b, /env \[\] \[beta\] \[\]/u, b);
  const cwdA = /cwd (\S+?)\\n/u.exec(a)?.[1];
  const cwdB = /cwd (\S+?)\\n/u.exec(b)?.[1];
  assert.ok(cwdA && cwdB && cwdA !== cwdB && !cwdA.startsWith(home.workspace), `${cwdA} ${cwdB}`);
  // Each wrote its own clone and was denied the other's.
  assert.equal((a.match(/wrote /gu) ?? []).length, 1, a);
  assert.equal((b.match(/wrote /gu) ?? []).length, 1, b);
  assert.ok((a.match(/denied /gu) ?? []).length >= 1, `A saw B's clone: ${a}`);
  assert.ok((b.match(/denied /gu) ?? []).length >= 1, `B saw A's clone: ${b}`);
  assert.match(a, /parent-denied/u);
  assert.match(b, /parent-denied/u);
  assert.deepEqual((await readdir(home.workspace)).sort(), ["README.md"], "the parent project is unchanged");
  const leftovers = await readdir(join(outputRootDir, "workspaces")).catch(() => []);
  assert.deepEqual(leftovers, [], "both clones were removed");
});
