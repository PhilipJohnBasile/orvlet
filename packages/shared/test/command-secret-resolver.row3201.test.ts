// Run with: pnpm exec tsx --test packages/shared/test/command-secret-resolver.row3201.test.ts
// Row 3201 (specs/secret-providers.md): secret providers are pluggable. A local command provider
// resolves cmd://<provider>/<key> through a user-configured executable, caches until Refresh and treats
// a failure as unset. Nothing is written and no value enters an error.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandSecretResolver, runSecretCommand } from "../src/command-secret-resolver-node.js";
import {
  isOnePasswordReference,
  parseCommandSecretReference,
  secretProvidersSettingSchema,
} from "../src/secret-providers.js";

test("row 3201: provider kinds are pluggable and only references or provider settings are stored", () => {
  assert.deepEqual(secretProvidersSettingSchema.parse([
    { id: "work", kind: "onepassword", label: "Work", account: "acme.1password.com" },
    { id: "vault", kind: "command", label: "My vault", command: "/usr/local/bin/my-vault" },
  ]).map((provider) => provider.kind), ["onepassword", "command"]);
  assert.equal(secretProvidersSettingSchema.safeParse([{ id: "x", kind: "command", label: "X", value: "secret" }]).success, false);
  assert.deepEqual(parseCommandSecretReference("cmd://vault/team/openai"), { providerId: "vault", key: "team/openai" });
  assert.equal(parseCommandSecretReference("cmd://Vault/key"), null);
  assert.equal(parseCommandSecretReference("cmd://vault/"), null);
  assert.equal(isOnePasswordReference("cmd://vault/key"), false);
});

test("row 3201: the command resolver runs <command> read <key>, caches until Refresh and is unset on failure", async () => {
  const events: string[] = [];
  let value = "command-secret";
  let fail = false;
  const resolver = createCommandSecretResolver({
    lookup: (id) => (id === "vault" ? { command: "/fake/vault" } : undefined),
    run: async (command, args) => {
      events.push(`${command} ${args.join(" ")}`);
      if (fail) throw new Error("vault locked");
      return `${value}\n`;
    },
  });
  assert.equal(await resolver.resolve("cmd://vault/team/openai"), "command-secret", "one trailing newline is removed");
  assert.deepEqual(events, ["/fake/vault read team/openai"]);
  value = "changed";
  assert.equal(await resolver.resolve("cmd://vault/team/openai"), "command-secret", "cached until Refresh");
  resolver.refresh();
  assert.equal(await resolver.resolve("cmd://vault/team/openai"), "changed");
  fail = true;
  resolver.refresh();
  assert.equal(await resolver.resolve("cmd://vault/team/openai"), undefined, "a failure is unset");
  assert.equal(await resolver.resolve("cmd://missing/team/openai"), undefined, "an unknown provider is unset");
});

test("row 3201: through a real process, the command receives read <key> and prints the value", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-command-vault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, "vault");
  await writeFile(command, `#!/bin/sh\n[ "$1" = read ] || exit 2\nprintf 'secret-for:%s' "$2"\n`);
  await chmod(command, 0o755);
  const resolver = createCommandSecretResolver({ lookup: () => ({ command }), run: runSecretCommand });
  assert.equal(await resolver.resolve("cmd://vault/team/openai"), "secret-for:team/openai");
  assert.equal(await resolver.resolve("cmd://vault/team/missing"), "secret-for:team/missing");
  const missing = createCommandSecretResolver({ lookup: () => ({ command: join(dir, "no-such-command") }), run: runSecretCommand });
  assert.equal(await missing.resolve("cmd://vault/team/openai"), undefined, "a missing command is unset, not a crash");
});
