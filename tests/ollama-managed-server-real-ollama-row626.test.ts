// Row 626 (specs/ollama-server-limits-row-626.md): Main's Ollama server module driving the user's
// real `ollama serve`. It proves that the limits Orvlet passes are the ones the real server reads
// (Ollama's own "server config" startup line), that readiness and Stop work against it, and that no
// process is left behind. It loads no model, so it cannot show requests being served in parallel.
//
// Opt-in: set ORVLET_TEST_OLLAMA_CLI to an installed `ollama` executable, for example
//   ORVLET_TEST_OLLAMA_CLI=/opt/homebrew/bin/ollama pnpm exec tsx --test tests/ollama-managed-server-real-ollama-row626.test.ts
// The server runs on a free loopback port (never 11434), with a temporary HOME and models folder,
// OLLAMA_NO_CLOUD=1, and inside the offline seatbelt profile (loopback only), so it never touches
// the user's models, keys or Ollama app, and cannot reach the network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildOfflineSeatbeltProfile, SANDBOX_EXEC_PATH, seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";
import type { OllamaManagedServerStatus } from "../packages/shared/src/ollama-managed-server.ts";
import { createOllamaManagedServer } from "../packages/desktop/src/main/ollamaManagedServer.ts";

const OLLAMA = process.env.ORVLET_TEST_OLLAMA_CLI?.trim();

async function skipReason(): Promise<string | undefined> {
  if (!OLLAMA) return "set ORVLET_TEST_OLLAMA_CLI to an installed ollama executable";
  try {
    await access(OLLAMA, fsConstants.X_OK);
  } catch {
    return `${OLLAMA} is not executable`;
  }
  return undefined;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("the real ollama serve reads the limits Orvlet passes and stops cleanly", { skip: await skipReason(), timeout: 90_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ollama-real-626-"));
  const models = join(home, "models");
  await mkdir(models);
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = await freePort();
  const statuses: OllamaManagedServerStatus[] = [];
  const offline = seatbeltCommandPrefix(buildOfflineSeatbeltProfile());
  // The watchdog wrapper `exec`s its arguments; put sandbox-exec in front of the real executable.
  const sandboxedSpawn = ((file: string, args: readonly string[], options: object) => {
    const executableIndex = args.indexOf(OLLAMA!);
    const wrapped = [...args.slice(0, executableIndex), SANDBOX_EXEC_PATH, ...offline, ...args.slice(executableIndex)];
    return spawn(file, wrapped, options);
  }) as unknown as typeof spawn;
  const server = createOllamaManagedServer({
    logger: { info: () => {}, warn: () => {} },
    readEnvironment: async () => ({
      PATH: `${dirname(OLLAMA!)}:/usr/bin:/bin`,
      HOME: home,
      OLLAMA_MODELS: models,
      OLLAMA_NO_CLOUD: "1",
    }),
    homeDirectory: home,
    port,
    spawnProcess: sandboxedSpawn,
    onStatus: (status) => statuses.push(status),
  });
  t.after(() => server.dispose());

  const status = await server.start({ limits: { numParallel: 3, maxLoadedModels: 2, maxQueue: 7 } });
  assert.equal(status.state, "running");
  assert.equal(status.executablePath, join(dirname(OLLAMA!), "ollama"));
  assert.match(status.version ?? "", /^\d+\.\d+/u, "the real server answered GET /api/version");

  const deadline = Date.now() + 10_000;
  while (!statuses.at(-1)?.reported && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    statuses.at(-1)?.reported,
    { numParallel: 3, maxLoadedModels: 2, maxQueue: 7 },
    "Ollama's own startup configuration shows the limits Orvlet passed",
  );

  const tags = (await (await fetch(`http://127.0.0.1:${port}/api/tags`)).json()) as { models?: unknown[] };
  assert.deepEqual(tags.models, [], "the server uses the temporary models folder, not the user's");

  const pid = status.pid!;
  const stopped = await server.stop();
  assert.equal(stopped.state, "stopped");
  assert.equal(isAlive(pid), false, "no ollama process is left behind");
});
