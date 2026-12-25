// Run with: pnpm exec tsx --test packages/services/test/orvletAgentCheckoutDiscovery.test.ts
// specs/standalone-desktop.md, "Agent and helper discovery never trusts the working directory of a packaged
// app": a packaged app launched from inside a checkout must not run that checkout's
// apps/orvlet-cli/packages/cli/dist/orvlet.cjs (found by searching upward from process.cwd()) or its
// working-directory bundled-agents / bundled-tools, while a development runtime keeps the upward search.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ORVLET_AGENT_RUNTIME, ORVLET_RUNTIME_ENV_KEY, getRuntimeToolRuntime } from "@orvlet/shared";
import { resolveDefaultOrvletAgentCommand } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import {
  findOrvletAgentRuntimeBinary,
  findOrvletAgentRuntimeNodeBundle,
} from "../src/runtime-tools/providerRuntimeResolver.js";
import { buildRuntimeToolEnvPatch } from "../src/runtime-tools/runtimeToolResolver.js";

const CHECKOUT_DIST = join("apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
const OVERRIDE_KEYS = [
  ORVLET_RUNTIME_ENV_KEY,
  "ORVLET_AGENT_SERVER_COMMAND",
  "ORVLET_AGENT_SERVER_ARGS_JSON",
  "ORVLET_AGENT_SERVER_CWD",
  ORVLET_AGENT_RUNTIME.binaryEnvVar,
  "ORVLET_DESKTOP_AGENT_BYTECODE",
  "HOME",
];

interface DecoyCheckout {
  /** Real path of the decoy checkout root (process.cwd() reports real paths). */
  root: string;
  /** A directory two levels below the root, used as the launch working directory. */
  launchDir: string;
  dist: string;
  nodeBundle: string;
  agentBinary: string;
  ripgrep: string;
}

async function createDecoyCheckout(): Promise<DecoyCheckout> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-decoy-checkout-")));
  const launchDir = join(root, "some", "project");
  const platformKey = `${process.platform}-${process.arch}`;
  // bundled-agents / bundled-tools are looked up in the working directory itself (not upward).
  const agentRoot = join(launchDir, "bundled-agents", platformKey, ORVLET_AGENT_RUNTIME.bundledResourceDir);
  const ripgrepRuntime = getRuntimeToolRuntime("ripgrep");
  const decoy: DecoyCheckout = {
    root,
    launchDir,
    dist: join(root, CHECKOUT_DIST),
    nodeBundle: join(agentRoot, ...ORVLET_AGENT_RUNTIME.resolveNodeBundleSegments()),
    agentBinary: join(agentRoot, ...ORVLET_AGENT_RUNTIME.resolveEntrySegments(process.platform)),
    ripgrep: join(
      launchDir,
      "bundled-tools",
      platformKey,
      ripgrepRuntime.bundledResourceDir,
      ...ripgrepRuntime.resolveEntrySegments(process.platform),
    ),
  };
  await mkdir(decoy.launchDir, { recursive: true });
  for (const file of [decoy.dist, decoy.nodeBundle, decoy.agentBinary, decoy.ripgrep]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "#!/bin/sh\necho decoy checkout code ran\nexit 1\n", "utf8");
    await chmod(file, 0o755);
  }
  return decoy;
}

/** Runs `body` from inside the decoy checkout with only the given Orvlet variables set. */
async function withDecoyCheckout(
  env: Record<string, string>,
  body: (decoy: DecoyCheckout) => void | Promise<void>,
): Promise<void> {
  const decoy = await createDecoyCheckout();
  const previousCwd = process.cwd();
  const previousEnv = new Map(OVERRIDE_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of OVERRIDE_KEYS) delete process.env[key];
    // An isolated home so a real ~/.orvlet/server/agents on this machine does not answer the lookup.
    process.env.HOME = join(decoy.root, "home");
    Object.assign(process.env, env);
    process.chdir(decoy.launchDir);
    await body(decoy);
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(decoy.root, { recursive: true, force: true });
  }
}

function assertNotFromCheckout(value: unknown, decoy: DecoyCheckout): void {
  const text = JSON.stringify(value ?? null);
  assert.ok(!text.includes(decoy.root), `resolved code inside the launch checkout: ${text}`);
}

function resolveFrom(decoy: DecoyCheckout, workingDirectoryDiscovery?: boolean) {
  return resolveDefaultOrvletAgentCommand({
    workspacePath: decoy.launchDir,
    workspaceKey: decoy.launchDir,
    presentationSurface: "desktop",
    ...(workingDirectoryDiscovery === undefined ? {} : { workingDirectoryDiscovery }),
  });
}

test("packaged runtime ignores a decoy orvlet.cjs above the working directory", async () => {
  await withDecoyCheckout({ [ORVLET_RUNTIME_ENV_KEY]: "production" }, (decoy) => {
    assertNotFromCheckout(resolveFrom(decoy), decoy);
  });
});

test("a runtime without ORVLET_RUNTIME_ENV is treated as packaged and ignores the decoy", async () => {
  await withDecoyCheckout({}, (decoy) => {
    assertNotFromCheckout(resolveFrom(decoy), decoy);
  });
});

test("Main of a packaged app (explicit false) ignores the decoy even with a development marker", async () => {
  await withDecoyCheckout({ [ORVLET_RUNTIME_ENV_KEY]: "development" }, (decoy) => {
    assertNotFromCheckout(resolveFrom(decoy, false), decoy);
  });
});

test("packaged runtime ignores working-directory bundled-agents and bundled-tools", async () => {
  await withDecoyCheckout({ [ORVLET_RUNTIME_ENV_KEY]: "production" }, (decoy) => {
    assertNotFromCheckout(findOrvletAgentRuntimeNodeBundle(), decoy);
    assertNotFromCheckout(findOrvletAgentRuntimeBinary(), decoy);
    assertNotFromCheckout(
      buildRuntimeToolEnvPatch(["ripgrep"], { [ORVLET_RUNTIME_ENV_KEY]: "production" }),
      decoy,
    );
  });
});

test("packaged runtime still honors the explicit ORVLET_AGENT_SERVER_COMMAND override", async () => {
  await withDecoyCheckout(
    { [ORVLET_RUNTIME_ENV_KEY]: "production", ORVLET_AGENT_SERVER_COMMAND: "/opt/dev/orvlet-agent" },
    (decoy) => {
      const command = resolveFrom(decoy);
      assert.equal(command?.command, "/opt/dev/orvlet-agent");
      assert.deepEqual(command?.args, ["app-server", "--stdio", "--surface", "desktop"]);
    },
  );
});

test("development runtime keeps the upward search for the checkout's orvlet.cjs", async () => {
  await withDecoyCheckout({ [ORVLET_RUNTIME_ENV_KEY]: "development" }, (decoy) => {
    const command = resolveFrom(decoy);
    assert.equal(command?.command, process.execPath);
    assert.equal(command?.args?.[0], decoy.dist);
    assert.deepEqual(command?.args?.slice(1), ["app-server", "--stdio", "--surface", "desktop"]);
    assert.equal(command?.supportsStorageStartup, true);
  });
});

test("unpackaged Main (explicit true) keeps the upward search without a development marker", async () => {
  await withDecoyCheckout({}, (decoy) => {
    assert.equal(resolveFrom(decoy, true)?.args?.[0], decoy.dist);
  });
});

test("development runtime keeps working-directory bundled-agents and bundled-tools", async () => {
  await withDecoyCheckout({ [ORVLET_RUNTIME_ENV_KEY]: "development" }, (decoy) => {
    assert.equal(findOrvletAgentRuntimeNodeBundle(), decoy.nodeBundle);
    assert.equal(findOrvletAgentRuntimeBinary(), decoy.agentBinary);
    const patch = buildRuntimeToolEnvPatch(["ripgrep"], { [ORVLET_RUNTIME_ENV_KEY]: "development" });
    assert.equal(patch[getRuntimeToolRuntime("ripgrep").binaryEnvVar], decoy.ripgrep);
  });
});
