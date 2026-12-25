// specs/github.md, "Authentication": ORVLET_GH_BINARY names the GitHub CLI for account probes too, not only for the
// Host's pull request calls; a relative or empty value is ignored. (Found by the row 3140 recheck.)
import assert from "node:assert/strict";
import test from "node:test";
import { createForgeAuth, createMemoryForgeSettingsStore } from "../src/git/forge/forgeAuth.ts";

async function probedCommand(env: NodeJS.ProcessEnv): Promise<string> {
  let command = "";
  const auth = createForgeAuth({
    settings: createMemoryForgeSettingsStore({ hosts: {} }),
    env: () => env,
    credentialStore: { load: async () => null, save: async () => {}, delete: async () => {} },
    run: async (cmd) => {
      if (!command) command = cmd;
      return { exitCode: 0, stdout: "github.com\n  Logged in to github.com account fixture\n", stderr: "", notFound: false };
    },
  });
  const result = await auth.resolve("github", "github.com");
  assert.ok(result.status);
  return command;
}

test("the account probe runs the gh named by an absolute ORVLET_GH_BINARY", async () => {
  assert.equal(await probedCommand({ ORVLET_GH_BINARY: "/opt/fixture/bin/gh" }), "/opt/fixture/bin/gh");
});

test("a relative or empty ORVLET_GH_BINARY is ignored (control: gh from PATH)", async () => {
  assert.equal(await probedCommand({ ORVLET_GH_BINARY: "bin/gh" }), "gh");
  assert.equal(await probedCommand({ ORVLET_GH_BINARY: "  " }), "gh");
  assert.equal(await probedCommand({}), "gh");
});
