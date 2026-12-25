// Run with: pnpm exec tsx --test tests/zai-provider-built-cli.row2921.test.ts   (needs the built CLI bundle)
// Row 2921: z.ai is an ordinary opt-in provider. With no provider configured nothing contacts a model; once a user adds
// a `zai` provider (their own key, here pointed at a loopback server that speaks the same chat-completions API) the
// protocol agent completes a chat with a tool call (apps/orvlet-cli/packages/bootstrap/test/zai-provider.row2921.test.ts).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, isolatedEnv, runCli, startFakeModel } from "./support/headlessServer.ts";

const skip = !cliBundleAvailable;

async function freshHome(): Promise<{ home: string; workspace: string }> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-zai-")));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  return { home, workspace };
}

test("no provider configured: no model request is made", { skip, timeout: 180_000 }, async () => {
  const model = await startFakeModel([{ text: ["should not be asked"] }]);
  const { home, workspace } = await freshHome();
  try {
    await runCli(["exec", "--cwd", workspace, "hello"], { env: isolatedEnv(home), cwd: workspace, timeoutMs: 120_000 }).catch(() => undefined);
    assert.equal(model.turnRequests.length, 0, "nothing contacts a model until a provider is added");
  } finally {
    await model.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
