import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createOnePasswordResolver, resolveEnvSecretReferences, runOpCli } from "../src/onepassword-resolver-node.js";
import { isOnePasswordReference, looksLikeSecretReference, secretProvidersSettingSchema } from "../src/secret-providers.js";

test("op:// references: valid shapes, invalid shapes, and the schema stores references not values", () => {
  for (const ok of ["op://Private/OpenAI/credential", "op://vault/item/section/field", "op://My Vault/item/field".replace("My Vault", "Vault")]) assert.equal(isOnePasswordReference(ok), true, ok);
  for (const bad of ["op://", "op://vault", "op://vault/", "op:// vault/item/field", "https://x/y/z", "op://v/i/f\n", `op://${"a".repeat(500)}/b/c`, "op://v//f"]) assert.equal(isOnePasswordReference(bad), false, bad);
  assert.equal(looksLikeSecretReference("op://anything"), true);
  assert.deepEqual(secretProvidersSettingSchema.parse([{ id: "work", kind: "onepassword", label: "Work", account: "acme.1password.com" }]).length, 1);
  assert.equal(secretProvidersSettingSchema.safeParse([{ id: "x", kind: "onepassword", label: "X", value: "secret" }]).success, false);
});

test("row3305: multi-reference batch runs one `op --cache=false inject -i <temp>` call and cleans up temp template", async () => {
  const calls: string[][] = [];
  let observedTemplatePath: string | undefined;
  const run = async (args: string[]) => {
    calls.push([...args]);
    assert.equal(args[0], "--cache=false", "every op invocation must pass --cache=false");
    if (args[1] === "inject") {
      const fileIndex = args.indexOf("-i");
      assert.ok(fileIndex > 0);
      observedTemplatePath = args[fileIndex + 1]!;
      const tpl = await readFile(observedTemplatePath, "utf8");
      return tpl
        .replace("{{ op://v/a/f }}", "alpha-secret")
        .replace("{{ op://v/b/f }}", "  spaced-secret  ")
        .replace("{{ op://v/empty/f }}", "   ");
    }
    if (args[1] === "read" && args.at(-1) === "op://v/empty/f") {
      return "   ";
    }
    throw new Error(`unexpected command: ${args.join(" ")}`);
  };

  const resolver = createOnePasswordResolver({ run, provider: { account: "acme.1password.com" } });
  const values = await resolver.resolveMany(["op://v/a/f", "op://v/b/f", "op://v/empty/f"]);
  assert.equal(calls.length, 1, "single op inject call resolves the entire batch in one unlock");
  assert.deepEqual(calls[0]?.slice(0, 5), ["--cache=false", "inject", "--account", "acme.1password.com", "-i"]);
  assert.equal(values.get("op://v/a/f"), "alpha-secret");
  assert.equal(values.get("op://v/b/f"), "  spaced-secret  ", "surrounding whitespace in non-empty secrets is preserved");
  assert.equal(values.has("op://v/empty/f"), false, "whitespace-only secret is treated as unset");
  assert.ok(observedTemplatePath);
  assert.equal(
    await lstat(dirname(observedTemplatePath)).then(() => true, () => false),
    false,
    "temporary template directory is removed immediately after op inject",
  );

  // Subsequent calls for resolved values hit the in-memory cache without spawning op again.
  const cachedEnv = await resolveEnvSecretReferences(
    { OPENAI_API_KEY: "op://v/a/f", SECOND: "op://v/b/f", PLAIN: "keep" },
    resolver,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(cachedEnv, { OPENAI_API_KEY: "alpha-secret", SECOND: "  spaced-secret  ", PLAIN: "keep" });

  // Whitespace-only / unset secret references are omitted from resolved env maps.
  const withMissing = await resolveEnvSecretReferences(
    { OPENAI_API_KEY: "op://v/a/f", PLAIN: "keep", MISSING: "op://v/empty/f" },
    resolver,
  );
  assert.deepEqual(withMissing, { OPENAI_API_KEY: "alpha-secret", PLAIN: "keep" });
});

test("one unlock per batch fallback: when op inject fails (e.g. a missing ref), first read runs alone then rest together; cached until refresh", async () => {
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const run = async (args: string[]) => {
    assert.equal(args[0], "--cache=false");
    if (args[1] === "inject") {
      throw new Error("inject failed due to missing item");
    }
    const reference = args.at(-1)!;
    events.push(`start ${reference}`);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((done) => setTimeout(done, 20));
    active -= 1;
    events.push(`end ${reference}`);
    if (reference.endsWith("missing")) throw new Error("not found");
    return `value-of-${reference}`;
  };
  const resolver = createOnePasswordResolver({ run, provider: { account: "acme" } });
  const refs = ["op://v/a/f", "op://v/b/f", "op://v/c/f", "op://v/x/missing"];
  const values = await resolver.resolveMany(refs);
  assert.deepEqual([...values.keys()], ["op://v/a/f", "op://v/b/f", "op://v/c/f"]);
  assert.equal(events.indexOf("end op://v/a/f") < events.indexOf("start op://v/b/f"), true, "the first lookup finished before the others started");
  assert.equal(maxActive, 3, "the rest ran together");
  const before = events.length;
  await resolver.resolveMany(refs.slice(0, 3));
  assert.equal(events.length, before, "cached: no new lookups");
  resolver.refresh();
  await resolver.resolve("op://v/a/f");
  assert.ok(events.length > before, "Refresh asks again");
  assert.equal(await resolver.resolve("not a reference"), undefined);
});

test("bounded: a lookup that never answers is unset after the timeout", async () => {
  const run = (_args: string[], _env: NodeJS.ProcessEnv, signal: AbortSignal) => new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const resolver = createOnePasswordResolver({ run, timeoutMs: 50 });
  const started = Date.now();
  assert.equal(await resolver.resolve("op://v/i/f"), undefined);
  assert.ok(Date.now() - started < 2000);
});

test("through a real process: a stand-in `op` executable on disk receives --cache=false read and --cache=false inject", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-op-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const op = join(dir, "op");
  await writeFile(
    op,
    `#!/bin/sh
echo "$@" >> "${dir}/calls.txt"
if [ "$1" = "--cache=false" ] && [ "$2" = "read" ]; then
  for last; do :; done
  printf 'secret-for:%s' "$last"
elif [ "$1" = "--cache=false" ] && [ "$2" = "inject" ]; then
  for last; do :; done
  sed -E 's/\\{\\{ (op:\\/\\/[^} ]+) \\}\\}/injected:\\1/g' "$last"
else
  exit 2
fi
`,
  );
  await chmod(op, 0o755);
  const resolver = createOnePasswordResolver({ run: runOpCli(op), provider: { account: "acme.1password.com" } });
  assert.equal(await resolver.resolve("op://Private/OpenAI/credential"), "secret-for:op://Private/OpenAI/credential");
  const batched = await resolver.resolveMany(["op://Private/Anthropic/key", "op://Private/Gemini/key"]);
  assert.equal(batched.get("op://Private/Anthropic/key"), "injected:op://Private/Anthropic/key");
  assert.equal(batched.get("op://Private/Gemini/key"), "injected:op://Private/Gemini/key");
  const callLog = await readFile(join(dir, "calls.txt"), "utf8");
  assert.match(callLog, /^--cache=false read --no-newline --account acme\.1password\.com op:\/\/Private\/OpenAI\/credential$/mu);
  assert.match(callLog, /^--cache=false inject --account acme\.1password\.com -i /mu);
  const failing = createOnePasswordResolver({ run: runOpCli(join(dir, "no-such-op")) });
  assert.equal(await failing.resolve("op://v/i/f"), undefined, "a missing CLI is unset, not a crash");
});
