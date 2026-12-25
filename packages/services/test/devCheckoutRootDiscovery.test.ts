// Run with: pnpm exec tsx --test packages/services/test/devCheckoutRootDiscovery.test.ts
// specs/standalone-desktop.md, "The development search stays inside the app's own checkout": a git
// worktree nested inside another checkout must resolve only its own agent and helpers, and fail with a
// clear error naming the build command when its own agent is not built.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { ORVLET_AGENT_RUNTIME, ORVLET_RUNTIME_ENV_KEY } from "@orvlet/shared";
import { resolveDefaultOrvletAgentCommand } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import {
  findCheckoutRoot,
  findUpwardWithinCheckout,
  withinCheckout,
} from "../src/runtime-tools/checkoutRoot.js";
import { findOrvletAgentRuntimeNodeBundle } from "../src/runtime-tools/providerRuntimeResolver.js";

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

interface Layout {
  main: string;
  worktree: string;
  launchDir: string;
}

async function touch(file: string, content = "decoy\n"): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

/** A main checkout (`.git` directory, built agent) with a nested worktree (`.git` file, no agent). */
async function createLayout(): Promise<Layout> {
  const main = await realpath(await mkdtemp(join(tmpdir(), "orvlet-main-checkout-")));
  await mkdir(join(main, ".git"), { recursive: true });
  await touch(join(main, CHECKOUT_DIST));
  await touch(join(main, "apps", "orvlet-cli", "packages", "cli", "src", "main.ts"));
  await touch(join(main, "node_modules", ".bin", "tsx"));
  const worktree = join(main, ".claude", "worktrees", "agent-x");
  await touch(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "agent-x")}\n`);
  await mkdir(join(worktree, "apps", "orvlet-cli"), { recursive: true });
  const launchDir = join(worktree, "packages", "desktop");
  await mkdir(launchDir, { recursive: true });
  return { main, worktree, launchDir };
}

async function withLayout(body: (layout: Layout) => void | Promise<void>): Promise<void> {
  const layout = await createLayout();
  const previousCwd = process.cwd();
  const previousEnv = new Map(OVERRIDE_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of OVERRIDE_KEYS) delete process.env[key];
    process.env.HOME = join(layout.main, "home");
    process.env[ORVLET_RUNTIME_ENV_KEY] = "development";
    process.chdir(layout.launchDir);
    await body(layout);
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(layout.main, { recursive: true, force: true });
  }
}

function resolveFrom(dir: string) {
  return resolveDefaultOrvletAgentCommand({
    workspacePath: dir,
    workspaceKey: dir,
    presentationSurface: "desktop",
    workingDirectoryDiscovery: true,
  });
}

test("the checkout root is the nearest .git directory or worktree gitdir file", async () => {
  await withLayout((layout) => {
    assert.equal(findCheckoutRoot(layout.launchDir), layout.worktree);
    assert.equal(findCheckoutRoot(join(layout.main, "apps")), layout.main);
    assert.equal(findUpwardWithinCheckout(CHECKOUT_DIST, layout.launchDir), null);
    assert.equal(
      findUpwardWithinCheckout(CHECKOUT_DIST, join(layout.main, "apps")),
      join(layout.main, CHECKOUT_DIST),
    );
  });
});

test("a nested worktree without its own agent fails instead of using the parent checkout's", async () => {
  await withLayout((layout) => {
    assert.throws(
      () => resolveFrom(layout.launchDir),
      (error: unknown) => {
        const message = (error as Error).message;
        assert.match(message, /pnpm --dir apps\/orvlet-cli build/);
        assert.ok(message.includes(layout.worktree), message);
        assert.ok(!message.includes(join(layout.main, CHECKOUT_DIST)), message);
        return true;
      },
    );
  });
});

test("a nested worktree with its own built agent uses it", async () => {
  await withLayout(async (layout) => {
    await touch(join(layout.worktree, CHECKOUT_DIST));
    const command = resolveFrom(layout.launchDir);
    assert.equal(command?.args?.[0], join(layout.worktree, CHECKOUT_DIST));
  });
});

test("the main checkout still finds its own agent", async () => {
  await withLayout((layout) => {
    const dir = join(layout.main, "packages", "desktop");
    process.chdir(layout.main);
    assert.equal(resolveFrom(dir)?.args?.[0], join(layout.main, CHECKOUT_DIST));
  });
});

test("working-directory helper candidates never leave the checkout root", async () => {
  await withLayout(async (layout) => {
    process.chdir(layout.worktree);
    const outside = join(layout.worktree, "..", "desktop", "bundled-agents");
    const inside = join(layout.worktree, "bundled-agents");
    assert.deepEqual(withinCheckout([inside, outside]), [inside]);
    // A parent-side `../desktop/bundled-agents` decoy is not used.
    const platformKey = `${process.platform}-${process.arch}`;
    const decoy = join(
      layout.worktree,
      "..",
      "desktop",
      "bundled-agents",
      platformKey,
      ORVLET_AGENT_RUNTIME.bundledResourceDir,
      ...ORVLET_AGENT_RUNTIME.resolveNodeBundleSegments(),
    );
    await touch(decoy);
    assert.ok(!JSON.stringify(findOrvletAgentRuntimeNodeBundle() ?? null).includes(".claude/worktrees/desktop"));
  });
});
