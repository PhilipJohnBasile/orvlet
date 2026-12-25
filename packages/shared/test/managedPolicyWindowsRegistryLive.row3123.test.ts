// SPDX-License-Identifier: Apache-2.0
// Row 3123, live on Windows (specs/managed-policy.md, "Windows"): the managed policy reader against
// real registry values under a throwaway HKCU key (the machine key HKLM\SOFTWARE\Policies\Orvlet
// needs an administrator), a real policy file under a ProgramData folder, and the generated ADMX
// checked against Windows' own windows.admx. The key is removed afterwards. Skipped elsewhere.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readManagedPolicySourcesSync } from "../src/managed-policy-node.ts";
import { WINDOWS_POLICY_KEY, buildWindowsPolicyTemplates, splitWindowsPolicyKey } from "../src/managed-policy-windows.ts";
import { windowsPowerShellPath, windowsSystem32Tool } from "../src/windows-system-tools.ts";

const WINDOWS = process.platform === "win32";
const ADMX_KEY = /key="([^"]+)"/u.exec(buildWindowsPolicyTemplates().admx)?.[1] ?? "";
// The test key mirrors the ADMX key under a throwaway HKCU root: HKCU\Software\OrvletPolicyTest-<hex>\SOFTWARE\Policies\Orvlet.
const ROOT = `Software\\OrvletPolicyTest-${randomBytes(6).toString("hex")}`;
const KEY = `HKCU\\${ROOT}\\${ADMX_KEY}`;

type Kind = "String" | "ExpandString" | "DWord" | "MultiString";

/** Writes (or with kind undefined, deletes) the Policy value through the .NET registry API. */
function setPolicy(kind: Kind | undefined, value?: string | number): void {
  const subkey = `${ROOT}\\${ADMX_KEY}`;
  const script = kind === undefined
    ? "$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:T_SUB,$true);if($k -and ($k.GetValueNames() -contains 'Policy')){$k.DeleteValue('Policy')}"
    : [
        "$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:T_SUB)",
        "$raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:T_VAL))",
        // if/else, not switch: switch output would unroll the REG_MULTI_SZ string array.
        `if('${kind}' -eq 'DWord'){$v=[int]$raw}elseif('${kind}' -eq 'MultiString'){[string[]]$v=@($raw)}else{$v=$raw}`,
        `$k.SetValue('Policy',$v,[Microsoft.Win32.RegistryValueKind]::${kind})`,
      ].join(";");
  execFileSync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    env: { ...process.env, T_SUB: subkey, T_VAL: Buffer.from(String(value ?? ""), "utf8").toString("base64") },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
}

function removeTestRoot(): void {
  try {
    execFileSync(windowsSystem32Tool("reg.exe"), ["delete", `HKCU\\${ROOT}`, "/f"], { stdio: "ignore", windowsHide: true });
  } catch {
    // Already gone.
  }
}

function keyExists(): boolean {
  try {
    execFileSync(windowsSystem32Tool("reg.exe"), ["query", `HKCU\\${ROOT}`], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function read(programData: string) {
  // packaged: true, so no ORVLET_MANAGED_* override applies: files come from <ProgramData>\Orvlet only.
  return readManagedPolicySourcesSync({ env: { ...process.env, ProgramData: programData }, platform: "win32", packaged: true, registryKey: KEY });
}

test("row 3123 live: the ADMX key and value name are what the reader reads", () => {
  assert.equal(ADMX_KEY, WINDOWS_POLICY_KEY.replace(/^HKLM\\/u, ""));
  assert.match(buildWindowsPolicyTemplates().admx, /valueName="Policy"/u);
  assert.deepEqual(splitWindowsPolicyKey(WINDOWS_POLICY_KEY), { hive: "HKLM", subkey: "SOFTWARE\\Policies\\Orvlet" });
  for (const bad of ["HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Orvlet", "HKU\\S-1-5-18\\Software", "HKLM\\", "HKCU\\a\\..\\b", "HKCU\\a\\\\b"]) {
    assert.equal(splitWindowsPolicyKey(bad), undefined, bad);
  }
});

test("row 3123 live: Windows' own windows.admx defines the SUPPORTED_Windows_10_0 the template references", { skip: !WINDOWS }, () => {
  const windowsAdmx = join(process.env.SystemRoot ?? "C:\\Windows", "PolicyDefinitions", "windows.admx");
  assert.ok(existsSync(windowsAdmx), windowsAdmx);
  const text = readFileSync(windowsAdmx, "utf8");
  assert.match(text, /<target\s+prefix="windows"\s+namespace="Microsoft\.Policies\.Windows"/u);
  assert.match(text, /<definition\s+name="SUPPORTED_Windows_10_0"/u);
  const { admx } = buildWindowsPolicyTemplates();
  assert.match(admx, /<using prefix="windows" namespace="Microsoft\.Policies\.Windows" \/>/u);
  assert.match(admx, /<supportedOn ref="windows:SUPPORTED_Windows_10_0" \/>/u);
});

test("row 3123 live: real registry values under a throwaway HKCU key, and a real ProgramData policy file", { skip: !WINDOWS }, (t) => {
  const programData = mkdtempSync(join(tmpdir(), "orvlet-row3123-pd-"));
  t.after(() => {
    removeTestRoot();
    rmSync(programData, { recursive: true, force: true });
    assert.equal(keyExists(), false, "the test key is removed");
  });

  // No key: no policy.
  let started = Date.now();
  assert.equal(read(programData).kind, "none");
  const absentMs = Date.now() - started;

  // A REG_SZ JSON document with non-ASCII text and line breaks is read exactly.
  // Latin-1 letters plus characters outside the OEM code page (euro sign, check mark, ohm sign): reg.exe
  // prints them changed or as "?", the exact read keeps them.
  const note = "Café ünï € ✓ Ω";
  const payload = `{\r\n  "requirements": { "version": 1, "allowRemoteAccess": false },\r\n  "settings": { "note": "${note}" }\r\n}`;
  setPolicy("String", payload);
  started = Date.now();
  const loaded = read(programData);
  const presentMs = Date.now() - started;
  assert.equal(loaded.kind, "profile", loaded.refusal);
  assert.equal(loaded.profilePath, `${KEY}\\Policy`);
  assert.deepEqual(JSON.parse(loaded.requirements?.text ?? "null"), { version: 1, allowRemoteAccess: false });
  assert.equal(JSON.parse(loaded.settings?.text ?? "null").note, note);
  // What reg.exe prints through a pipe is not the value (OEM code page): the reader does not use it.
  const regText = execFileSync(windowsSystem32Tool("reg.exe"), ["query", KEY, "/v", "Policy"], { windowsHide: true }).toString("utf8");
  assert.equal(regText.includes(note), false, "reg.exe output is not the exact value");

  // The same policy plus a file in <ProgramData>\Orvlet is refused (fail closed).
  mkdirSync(join(programData, "Orvlet"));
  writeFileSync(join(programData, "Orvlet", "managed-requirements.json"), JSON.stringify({ version: 1 }));
  const conflict = read(programData);
  assert.equal(conflict.kind, "refused");
  assert.match(conflict.refusal ?? "", /registry policy .* and a policy file .*managed-requirements\.json/u);
  // The file alone is the policy.
  setPolicy(undefined);
  const fileOnly = read(programData);
  assert.equal(fileOnly.kind, "files");
  assert.equal(fileOnly.requirements?.path, join(programData, "Orvlet", "managed-requirements.json"));
  rmSync(join(programData, "Orvlet"), { recursive: true, force: true });

  // Other kinds, an empty value and invalid JSON are refused.
  const refusals: Array<[Kind, string | number, RegExp]> = [
    ["ExpandString", '{"requirements":{"version":1}}', /must be REG_SZ, not REG_EXPAND_SZ/u],
    ["DWord", 1, /must be REG_SZ, not REG_DWORD/u],
    ["MultiString", '{"requirements":{"version":1}}', /must be REG_SZ, not REG_MULTI_SZ/u],
    ["String", "", /is empty/u],
    ["String", "{not json", /not valid JSON/u],
  ];
  for (const [kind, value, pattern] of refusals) {
    setPolicy(undefined);
    setPolicy(kind, value);
    const result = read(programData);
    assert.equal(result.kind, "refused", `${kind} ${String(value)}`);
    assert.match(result.refusal ?? "", pattern);
  }

  // A key that is not HKLM or HKCU is refused, not read.
  const odd = readManagedPolicySourcesSync({ env: { ...process.env, ProgramData: programData }, platform: "win32", packaged: true, registryKey: "HKU\\.DEFAULT\\Software" });
  assert.equal(odd.kind, "refused");
  t.diagnostic(`absent read ${absentMs} ms, present read ${presentMs} ms`);
});
