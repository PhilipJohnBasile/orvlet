// Run with: pnpm exec tsx --test tests/permission-profiles.test.ts
// Permission profiles (specs/permission-profiles.md): the settings schema (reserved ids, limits),
// built-in profiles, lookup, the policy a profile gives, and the widening rules that decide whether
// choosing a profile needs the Full access style confirmation. A profile never grants more than the
// user chose: every widening is named, and narrowing profiles produce none.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMMAND_SANDBOX_POLICY,
  commandSandboxSettingsSchema,
  commandSandboxSettingsUpdateSchema,
  parseCommandSandboxSettingsText,
  withPermissionProfile,
  type CommandSandboxPolicy,
  type CommandSandboxSettings,
} from "../packages/shared/src/command-sandbox.ts";
import {
  BUILT_IN_PERMISSION_PROFILES,
  findPermissionProfile,
  listPermissionProfiles,
  permissionProfileFromPolicy,
  permissionProfileIdFromName,
  permissionProfilePolicy,
  permissionProfileRequestSchema,
  permissionProfileWidening,
} from "../packages/shared/src/permission-profiles.ts";

const readOnly: CommandSandboxPolicy = { mode: "read-only", network: "off", autoApprove: false };
const workspaceOff: CommandSandboxPolicy = { mode: "workspace-write", network: "off", autoApprove: false };

test("user profiles are validated; built-in ids are reserved", () => {
  const settings = {
    version: 1,
    permissionProfiles: { ci: { name: "CI", mode: "workspace-write", network: "allowlist", networkPresets: ["npm"] } },
  };
  const parsed = commandSandboxSettingsSchema.parse(settings);
  assert.equal(parsed.permissionProfiles?.ci?.network, "allowlist");
  assert.equal(parsed.permissionProfiles?.ci?.autoApprove, false, "automatic approval is off unless chosen");
  for (const id of ["read-only", "workspace", "full-access"]) {
    const result = parseCommandSandboxSettingsText(
      JSON.stringify({ version: 1, permissionProfiles: { [id]: { name: "Mine", mode: "read-only" } } }),
    );
    assert.equal(result.ok, false, `${id} is reserved`);
  }
  assert.equal(
    commandSandboxSettingsSchema.safeParse({ version: 1, permissionProfiles: { "Bad Id": { name: "x", mode: "read-only" } } })
      .success,
    false,
  );
  // A profile without a network choice gets network off, never on.
  assert.equal(
    commandSandboxSettingsSchema.parse({ version: 1, permissionProfiles: { a: { name: "A", mode: "workspace-write" } } })
      .permissionProfiles?.a?.network,
    "off",
  );
});

test("the Host update schema accepts profile saves and deletes, never a built-in id", () => {
  assert.equal(
    commandSandboxSettingsUpdateSchema.safeParse({ scope: "profile", id: "ci", profile: { name: "CI", mode: "read-only" } })
      .success,
    true,
  );
  assert.equal(commandSandboxSettingsUpdateSchema.safeParse({ scope: "profile", id: "ci", profile: null }).success, true);
  const base: CommandSandboxSettings = { version: 1 };
  assert.throws(() => withPermissionProfile(base, "workspace", { name: "W", mode: "full-access", network: "on", autoApprove: false }));
  const saved = withPermissionProfile(base, "ci", { name: "CI", mode: "read-only", network: "off", autoApprove: false });
  assert.equal(saved.permissionProfiles?.ci?.name, "CI");
  assert.equal(withPermissionProfile(saved, "ci", null).permissionProfiles, undefined);
});

test("built-in and user profiles are listed and found; unknown ids are not", () => {
  const settings: CommandSandboxSettings = {
    version: 1,
    permissionProfiles: { zeta: { name: "Zeta", mode: "read-only", network: "off", autoApprove: false } },
  };
  assert.deepEqual(
    listPermissionProfiles(settings).map((entry) => entry.id),
    ["read-only", "workspace", "full-access", "zeta"],
  );
  assert.equal(findPermissionProfile(settings, "workspace")?.builtIn, true);
  assert.equal(findPermissionProfile(settings, "zeta")?.builtIn, false);
  assert.equal(findPermissionProfile(settings, "missing"), undefined);
  assert.equal(findPermissionProfile(undefined, "zeta"), undefined, "no user profiles from an unusable file");
  assert.equal(BUILT_IN_PERMISSION_PROFILES["full-access"]?.approvalMode, "full");
});

test("a profile's policy keeps the base environment and records the profile id", () => {
  const policy = permissionProfilePolicy("workspace", BUILT_IN_PERMISSION_PROFILES.workspace!, {
    environment: { inherit: "core" },
  });
  assert.deepEqual(policy, {
    mode: "workspace-write",
    network: "off",
    autoApprove: true,
    environment: { inherit: "core" },
    profile: "workspace",
  });
  const back = permissionProfileFromPolicy("  Mine ", { ...workspaceOff, allowedDomains: ["a.example.com"] });
  assert.equal(back.name, "Mine");
  assert.deepEqual(back.allowedDomains, ["a.example.com"]);
});

test("names become ids; a built-in name gets its own id", () => {
  assert.equal(permissionProfileIdFromName("My CI"), "my-ci");
  assert.equal(permissionProfileIdFromName("Read only"), "read-only-custom");
  assert.equal(permissionProfileIdFromName("!!!"), undefined);
});

test("widening names a less restrictive sandbox mode", () => {
  assert.deepEqual(permissionProfileWidening(readOnly, readOnly), []);
  assert.match(permissionProfileWidening(readOnly, workspaceOff).join(" "), /change files in the project folder/u);
  assert.match(
    permissionProfileWidening(workspaceOff, { mode: "full-access", network: "on", autoApprove: false }).join(" "),
    /without the sandbox/u,
  );
});

test("widening names network, hosts, folders and automatic approval", () => {
  assert.match(permissionProfileWidening(workspaceOff, { ...workspaceOff, network: "on" }).join(" "), /use the network/u);
  assert.match(
    permissionProfileWidening(workspaceOff, { ...workspaceOff, network: "allowlist" }).join(" "),
    /allowed hosts/u,
  );
  const npmAllowlist: CommandSandboxPolicy = { ...workspaceOff, network: "allowlist", networkPresets: ["npm"] };
  assert.deepEqual(permissionProfileWidening(npmAllowlist, npmAllowlist), []);
  assert.match(
    permissionProfileWidening(npmAllowlist, { ...npmAllowlist, allowedDomains: ["api.example.com"] }).join(" "),
    /more hosts: api\.example\.com/u,
  );
  assert.match(
    permissionProfileWidening(workspaceOff, { ...workspaceOff, extraWritableRoots: ["/opt/shared"] }).join(" "),
    /\/opt\/shared/u,
  );
  assert.match(
    permissionProfileWidening(workspaceOff, { ...workspaceOff, autoApprove: true }).join(" "),
    /without asking/u,
  );
});

test("narrowing profiles produce no widening; Full access current policy is only widened by automatic approval", () => {
  const full = DEFAULT_COMMAND_SANDBOX_POLICY;
  assert.deepEqual(permissionProfileWidening(full, readOnly), []);
  assert.deepEqual(permissionProfileWidening(full, { ...workspaceOff, network: "on", extraWritableRoots: ["/x"] }), []);
  assert.deepEqual(
    permissionProfileWidening(full, permissionProfilePolicy("full-access", BUILT_IN_PERMISSION_PROFILES["full-access"]!)),
    [],
    "the Full access profile adds nothing to Full access (its approval mode is the composer's business)",
  );
  assert.match(
    permissionProfileWidening(full, permissionProfilePolicy("workspace", BUILT_IN_PERMISSION_PROFILES.workspace!)).join(" "),
    /without asking/u,
  );
  // Read only never widens anything.
  const onAllowlist: CommandSandboxPolicy = { mode: "workspace-write", network: "on", autoApprove: true };
  assert.deepEqual(permissionProfileWidening(onAllowlist, readOnly), []);
});

test("a createSession request carries only an id and an explicit confirmation", () => {
  assert.equal(permissionProfileRequestSchema.safeParse({ id: "workspace" }).success, true);
  assert.equal(permissionProfileRequestSchema.safeParse({ id: "workspace", allowWidening: true }).success, true);
  assert.equal(permissionProfileRequestSchema.safeParse({ id: "workspace", allowWidening: false }).success, false);
  assert.equal(
    permissionProfileRequestSchema.safeParse({ id: "workspace", policy: { mode: "full-access" } }).success,
    false,
    "a client cannot send a policy of its own",
  );
});
