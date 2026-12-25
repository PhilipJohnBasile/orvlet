// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/policy-command.row3172.test.ts
// Rows 3122 and 3172 (specs/managed-policy.md, "Tooling"): `orvlet policy show|check|templates` read the
// administrator's files or device profile, print what they do and make no network call.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordLoadedManagedPolicy } from "@orvlet/shared/managed-policy-report-node";
import { runPolicyCommand } from "../src/policy-command.js";

function sink() {
  let text = "";
  const stream = new Writable({ write(chunk, _enc, done) { text += String(chunk); done(); } });
  return { stream, text: () => text };
}

async function run(argv: string[], env: NodeJS.ProcessEnv, home: string) {
  const out = sink();
  const err = sink();
  const code = await runPolicyCommand({ argv, stdout: out.stream, stderr: err.stream, env, home });
  return { code, out: out.text(), err: err.text() };
}

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-policy-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prefs = join(dir, "prefs");
  await mkdir(prefs);
  const env = {
    ORVLET_MANAGED_PREFERENCES_DIR: prefs,
    ORVLET_MANAGED_POLICY_FILE: join(dir, "managed-settings.json"),
    ORVLET_MANAGED_REQUIREMENTS_FILE: join(dir, "managed-requirements.json"),
  } as NodeJS.ProcessEnv;
  return { dir, env };
}

test("show: no policy, then files with locked and default keys, a fingerprint and the Local Host state", async (t) => {
  const { dir, env } = await fixture(t);
  const none = await run(["show"], env, dir);
  assert.equal(none.code, 0);
  assert.match(none.out, /Source: none/u);

  await writeFile(join(dir, "managed-settings.json"), JSON.stringify({
    computerUseEnabled: { value: false, locked: true },
    memoryEnabled: { value: false, locked: false },
    notARealSetting: 1,
  }));
  await writeFile(join(dir, "managed-requirements.json"), JSON.stringify({ version: 1, allowedPermissionModes: ["build"], allowRemoteAccess: false }));
  const shown = await run(["show"], env, dir);
  assert.equal(shown.code, 0, shown.out + shown.err);
  assert.match(shown.out, /Source: policy files/u);
  assert.match(shown.out, /Settings locked by the administrator: computerUseEnabled/u);
  assert.match(shown.out, /Settings defaulted \(the user may change\): memoryEnabled/u);
  assert.match(shown.out, /Rejected keys: notARealSetting/u);
  assert.match(shown.out, /Permission modes allowed: build/u);
  assert.match(shown.out, /Remote access and LAN sharing: off/u);
  const fingerprint = /Fingerprint \(SHA-256\): ([0-9a-f]{64})/u.exec(shown.out)?.[1];
  assert.ok(fingerprint);
  assert.match(shown.out, /has not recorded loading/u);

  await recordLoadedManagedPolicy(fingerprint, dir);
  assert.match((await run(["show"], env, dir)).out, /running Local Host loaded this policy/u);
  await recordLoadedManagedPolicy("0".repeat(64), dir);
  assert.match((await run(["show"], env, dir)).out, /Restart Orvlet to apply the installed policy/u);

  const json = JSON.parse((await run(["show", "--json"], env, dir)).out);
  assert.equal(json.sources.fingerprint, fingerprint);
});

test("check: validates a file offline and names what is wrong", async (t) => {
  const { dir, env } = await fixture(t);
  const good = join(dir, "managed-requirements.json");
  await writeFile(good, JSON.stringify({ version: 1, allowedSandboxModes: ["read-only"], allowWebhookIntake: false }));
  const ok = await run(["check", good], env, dir);
  assert.equal(ok.code, 0);
  assert.match(ok.out, /Command sandbox modes allowed: read-only/u);
  assert.match(ok.out, /Local webhook intake: off/u);

  const bad = join(dir, "bad-requirements.json");
  await writeFile(bad, JSON.stringify({ version: 1, allowedPermissionModes: ["nonsense"] }));
  const failed = await run(["check", bad], env, dir);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /bad-requirements\.json: The managed requirements file is invalid/u);

  const badSettings = join(dir, "managed-settings.json");
  await writeFile(badSettings, JSON.stringify({ memoryEnabled: "yes" }));
  const failedSettings = await run(["check", badSettings], env, dir);
  assert.equal(failedSettings.code, 1);
  assert.match(failedSettings.out, /invalid value for memoryEnabled/u);
  assert.equal((await run(["check", join(dir, "missing.json")], env, dir)).code, 1);
});

test("show reports a refused policy (profile and file together) and exits 1 naming both", async (t) => {
  if (process.platform !== "darwin") return t.skip("configuration profiles are macOS only");
  const { dir, env } = await fixture(t);
  await writeFile(join(dir, "managed-requirements.json"), JSON.stringify({ version: 1 }));
  await writeFile(
    join(env.ORVLET_MANAGED_PREFERENCES_DIR!, "dev.orvlet.app.plist"),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>requirements</key><dict><key>version</key><integer>1</integer></dict></dict></plist>',
  );
  const shown = await run(["show"], env, dir);
  assert.equal(shown.code, 1);
  assert.match(shown.out, /Source: refused/u);
  assert.match(shown.out, /both installed/u);
  assert.match(shown.out, /managed-requirements\.json/u);
  assert.match(shown.out, /will not start/u);
});

test("templates: writes a .mobileconfig carrying the same keys; refuses an invalid file and null values", async (t) => {
  const { dir, env } = await fixture(t);
  const settings = join(dir, "managed-settings.json");
  const requirements = join(dir, "managed-requirements.json");
  await writeFile(settings, JSON.stringify({ computerUseEnabled: { value: false, locked: true } }));
  await writeFile(requirements, JSON.stringify({ version: 1, allowRemoteAccess: false }));
  const out = join(dir, "out");
  const written = await run(["templates", out, "--settings", settings, "--requirements", requirements], env, dir);
  assert.equal(written.code, 0, written.err);
  const text = await readFile(join(out, "macos", "orvlet.mobileconfig"), "utf8");
  assert.match(text, /<string>dev\.orvlet\.app<\/string>/u);
  assert.match(text, /<key>allowRemoteAccess<\/key>\s*<false\/>/u);
  assert.match(text, /<key>computerUseEnabled<\/key>/u);
  assert.match(await readFile(join(out, "windows", "orvlet.admx"), "utf8"), /valueName="Policy"/u);
  assert.match(await readFile(join(out, "windows", "en-US", "orvlet.adml"), "utf8"), /policyDefinitionResources/u);

  await writeFile(requirements, JSON.stringify({ version: 1, allowedPermissionModes: ["nonsense"] }));
  assert.equal((await run(["templates", join(dir, "o2"), "--requirements", requirements], env, dir)).code, 1);
  assert.equal((await run(["templates"], env, dir)).code, 1);
  assert.equal((await run(["bogus"], env, dir)).code, 1);
});

test("settings: lists manageable settings and requirements including enablePreviewTunnel and text-generator allowlists", async (t) => {
  const { dir, env } = await fixture(t);
  const allJson = await run(["settings", "--json"], env, dir);
  assert.equal(allJson.code, 0, allJson.err);
  const parsed = JSON.parse(allJson.out) as {
    scope: string;
    count: number;
    settings: Array<{ key: string; scope: string; type: string; defaultValue: unknown; description: string }>;
  };
  assert.equal(parsed.scope, "all");
  assert.equal(parsed.count, parsed.settings.length);
  const byKey = new Map(parsed.settings.map((entry) => [`${entry.scope}:${entry.key}`, entry]));
  assert.ok(byKey.has("requirements:enablePreviewTunnel"));
  assert.ok(byKey.has("requirements:allowedTextGeneratorProviders"));
  assert.ok(byKey.has("requirements:allowedTextGeneratorModels"));
  assert.ok(byKey.has("settings:enablePreviewTunnel"));
  assert.ok(byKey.has("settings:textGenerators"));
  assert.ok(byKey.has("settings:usageRetentionDays"));
  assert.equal(byKey.get("requirements:enablePreviewTunnel")?.defaultValue, true);
  assert.equal(byKey.get("requirements:allowedTextGeneratorProviders")?.defaultValue, null);
  assert.ok(byKey.get("requirements:enablePreviewTunnel")?.description.length);

  const reqOnly = await run(["settings", "--scope", "requirements"], env, dir);
  assert.equal(reqOnly.code, 0, reqOnly.err);
  assert.match(reqOnly.out, /\[requirements\] enablePreviewTunnel/u);
  assert.match(reqOnly.out, /\[requirements\] allowedTextGeneratorProviders/u);
  assert.match(reqOnly.out, /\[requirements\] allowedTextGeneratorModels/u);
  assert.doesNotMatch(reqOnly.out, /\[settings\]/u);

  const badScope = await run(["settings", "--scope", "invalid"], env, dir);
  assert.equal(badScope.code, 1);
});
