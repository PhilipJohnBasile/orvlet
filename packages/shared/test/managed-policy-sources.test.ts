import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jsonToPlistXml } from "../src/managed-policy.js";
import { readManagedPolicySources, readManagedPolicySourcesSync } from "../src/managed-policy-node.js";
import { profileTemplateFor, reportManagedSources } from "../src/managed-policy-report-node.js";
import { loadAdministratorRequirements, managedRequirementsCandidatePaths } from "../src/managed-requirements-node.js";
import { buildWindowsPolicyTemplates } from "../src/managed-policy-windows.js";
import { isManagedFeatureAllowed } from "../src/managed-requirements.js";

const darwinOnly = process.platform === "darwin" ? test : test.skip;

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-policy-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prefs = join(dir, "Managed Preferences");
  await mkdir(prefs, { recursive: true });
  const env = {
    ORVLET_MANAGED_PREFERENCES_DIR: prefs,
    ORVLET_MANAGED_POLICY_FILE: join(dir, "managed-settings.json"),
    ORVLET_MANAGED_REQUIREMENTS_FILE: join(dir, "managed-requirements.json"),
  } as NodeJS.ProcessEnv;
  const writeProfile = async (payload: unknown, where = prefs) => {
    const xml = jsonToPlistXml(payload);
    assert.ok(xml.ok);
    await mkdir(where, { recursive: true });
    await writeFile(join(where, "dev.orvlet.app.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n${xml.xml}\n</plist>\n`);
  };
  return { dir, prefs, env, writeProfile };
}

darwinOnly("a device profile supplies settings and requirements (row 3122)", async (t) => {
  const { env, writeProfile } = await fixture(t);
  await writeProfile({
    settings: { computerUseEnabled: { value: false, locked: true } },
    requirements: { version: 1, allowedPermissionModes: ["build"], allowRemoteAccess: false },
  });
  const sources = await readManagedPolicySources({ env, platform: "darwin", packaged: false });
  assert.equal(sources.kind, "profile");
  assert.equal(readManagedPolicySourcesSync({ env, platform: "darwin", packaged: false }).fingerprint, sources.fingerprint);
  const state = await loadAdministratorRequirements({ env, platform: "darwin" });
  assert.equal(state.error, undefined);
  assert.deepEqual(state.requirements?.allowedPermissionModes, ["build"]);
  assert.equal(isManagedFeatureAllowed(state.requirements, "remoteAccess"), false);
  assert.equal(isManagedFeatureAllowed(state.requirements, "webhookIntake"), true);
  const report = reportManagedSources(sources);
  assert.deepEqual(report.settings?.lockedKeys, ["computerUseEnabled"]);
  assert.deepEqual(report.problems, []);
});

darwinOnly("user-level profiles are never read (row 3122)", async (t) => {
  const { env, prefs, writeProfile } = await fixture(t);
  await writeProfile({ requirements: { version: 1, allowedPermissionModes: ["build"] } }, join(prefs, "501"));
  const sources = await readManagedPolicySources({ env, platform: "darwin", packaged: false });
  assert.equal(sources.kind, "none");
  assert.equal((await loadAdministratorRequirements({ env, platform: "darwin" })).requirements, null);
});

darwinOnly("a profile together with a policy file is refused and fails closed (row 3122)", async (t) => {
  const { dir, env, writeProfile } = await fixture(t);
  await writeProfile({ requirements: { version: 1, allowedPermissionModes: ["yolo"] } });
  await writeFile(join(dir, "managed-requirements.json"), JSON.stringify({ version: 1 }));
  const sources = await readManagedPolicySources({ env, platform: "darwin", packaged: false });
  assert.equal(sources.kind, "refused");
  assert.match(sources.refusal ?? "", /both installed/u);
  assert.match(sources.refusal ?? "", /managed-requirements\.json/u);
  const state = await loadAdministratorRequirements({ env, platform: "darwin" });
  assert.deepEqual(state.requirements?.allowedPermissionModes, ["build"], "fail closed: least permissive");
  assert.equal(state.requirements?.allowRemoteAccess, false);
  assert.match(state.error ?? "", /both installed/u);
  assert.equal(reportManagedSources(sources).problems.length, 1);
});

darwinOnly("a profile with an unknown payload key is refused", async (t) => {
  const { env, writeProfile } = await fixture(t);
  await writeProfile({ settings: {}, bogus: 1 });
  const sources = await readManagedPolicySources({ env, platform: "darwin", packaged: false });
  assert.equal(sources.kind, "refused");
  assert.match(sources.refusal ?? "", /invalid/u);
});

test("managed requirements location follows the platform (row 3123 path fix)", () => {
  assert.deepEqual(managedRequirementsCandidatePaths({}, "darwin", true), [
    "/Library/Application Support/Orvlet/managed-requirements.json",
    "/etc/orvlet/managed-requirements.json",
  ]);
  assert.deepEqual(managedRequirementsCandidatePaths({ ProgramData: "D:\\PD" }, "win32", true), ["D:\\PD\\Orvlet\\managed-requirements.json"]);
  assert.deepEqual(managedRequirementsCandidatePaths({}, "linux", true), ["/etc/orvlet/managed-requirements.json"]);
});

darwinOnly("the generated .mobileconfig is a valid plist that round-trips to the payload (row 3122)", async (t) => {
  const { dir } = await fixture(t);
  const template = profileTemplateFor({ computerUseEnabled: { value: false, locked: true } }, { version: 1, allowRemoteAccess: false });
  assert.ok(template.ok);
  const file = join(dir, "orvlet.mobileconfig");
  await writeFile(file, template.xml);
  execFileSync("/usr/bin/plutil", ["-lint", file]);
  const json = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]).toString());
  assert.equal(json.PayloadType, "Configuration");
  assert.equal(json.PayloadContent[0].PayloadType, "dev.orvlet.app");
  assert.deepEqual(json.PayloadContent[0].requirements, { version: 1, allowRemoteAccess: false });
  assert.deepEqual(json.PayloadContent[0].settings, { computerUseEnabled: { value: false, locked: true } });
  assert.deepEqual(profileTemplateFor({ a: 1 }), profileTemplateFor({ a: 1 }), "the same policy gives the same profile");
});

test("a profile cannot carry null", () => {
  const template = profileTemplateFor({ orvletEngineMemoryLimitBytes: null });
  assert.equal(template.ok, false);
});

const REG_HEAD = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Orvlet\r\n";
const regOutput = (type: string, value: string) => `${REG_HEAD}    Policy    ${type}    ${value}\r\n`;

test("Windows registry Policy REG_SZ supplies the policy (row 3123)", async (t) => {
  const { dir } = await fixture(t);
  const payload = JSON.stringify({ requirements: { version: 1, allowRemoteAccess: false } });
  const sources = await readManagedPolicySources({
    env: { ProgramData: join(dir, "none"), ORVLET_MANAGED_POLICY_FILE: join(dir, "x.json"), ORVLET_MANAGED_REQUIREMENTS_FILE: join(dir, "y.json") } as NodeJS.ProcessEnv,
    platform: "win32",
    packaged: false,
    registryQuery: () => regOutput("REG_SZ", payload),
  });
  assert.equal(sources.kind, "profile");
  assert.match(sources.requirements?.text ?? "", /allowRemoteAccess/);
  assert.match(sources.profilePath ?? "", /Policies\\Orvlet\\Policy/);
});

test("Windows registry value plus a policy file is refused, and a control with no file loads (row 3123)", async (t) => {
  const { dir } = await fixture(t);
  const file = join(dir, "managed-requirements.json");
  const env = { ORVLET_MANAGED_POLICY_FILE: join(dir, "managed-settings.json"), ORVLET_MANAGED_REQUIREMENTS_FILE: file } as NodeJS.ProcessEnv;
  const registryQuery = () => regOutput("REG_SZ", JSON.stringify({ requirements: { version: 1 } }));
  const control = readManagedPolicySourcesSync({ env, platform: "win32", packaged: false, registryQuery });
  assert.equal(control.kind, "profile");
  await writeFile(file, JSON.stringify({ version: 1, allowRemoteAccess: false }));
  const refused = readManagedPolicySourcesSync({ env, platform: "win32", packaged: false, registryQuery });
  assert.equal(refused.kind, "refused");
  assert.match(refused.refusal ?? "", /registry policy .* and a policy file/);
});

test("Windows registry Policy of the wrong type or invalid JSON is refused; no key means none (row 3123)", async (t) => {
  const { dir } = await fixture(t);
  const env = { ORVLET_MANAGED_POLICY_FILE: join(dir, "a.json"), ORVLET_MANAGED_REQUIREMENTS_FILE: join(dir, "b.json") } as NodeJS.ProcessEnv;
  const read = (registryQuery: () => string | undefined) => readManagedPolicySourcesSync({ env, platform: "win32", packaged: false, registryQuery });
  assert.match(read(() => regOutput("REG_DWORD", "0x1")).refusal ?? "", /must be REG_SZ/);
  assert.match(read(() => regOutput("REG_SZ", "{not json")).refusal ?? "", /not valid JSON/);
  assert.equal(read(() => undefined).kind, "none");
});

test("a REG_SZ policy with line breaks is read whole from reg query text (row 3123)", (t) => {
  const env = {} as NodeJS.ProcessEnv;
  const multiLine = `${REG_HEAD}    Policy    REG_SZ    {\r\n  "requirements": { "version": 1 }\r\n}\r\n\r\n`;
  const sources = readManagedPolicySourcesSync({ env, platform: "win32", packaged: true, registryQuery: () => multiLine });
  assert.equal(sources.kind, "profile", sources.refusal);
  assert.deepEqual(JSON.parse(sources.requirements?.text ?? "null"), { version: 1 });
  t.diagnostic("before the fix only the first line ({) was taken and the policy was refused as invalid JSON");
});

test("ADMX and ADML templates describe the Policy REG_SZ value (row 3123)", () => {
  const { admx, adml } = buildWindowsPolicyTemplates();
  assert.match(admx, /key="SOFTWARE\\Policies\\Orvlet"/);
  assert.match(admx, /valueName="Policy"/);
  assert.match(admx, /<policyDefinitions /);
  assert.match(adml, /<policyDefinitionResources /);
  assert.match(adml, /id="ManagedPolicy"/);
});
