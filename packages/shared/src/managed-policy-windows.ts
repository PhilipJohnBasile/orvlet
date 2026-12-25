/**
 * Windows managed policy (specs/managed-policy.md, "Windows"): the machine policy key, the `Policy`
 * REG_SZ value parsers, the exact registry read script and the ADMX/ADML Group Policy templates.
 * Pure text; no registry access here.
 */

export const WINDOWS_POLICY_KEY = "HKLM\\SOFTWARE\\Policies\\Orvlet";
export const WINDOWS_POLICY_VALUE = "Policy";

/**
 * Reads the `Policy` value out of `reg query <key> /v Policy` output; only a REG_SZ value counts.
 * A value with line breaks continues over the following lines, so everything after the type is the
 * value. This is a test seam and a fallback shape: the reader takes the exact value from
 * `parseWindowsRegistryRead`, because `reg query` writes non-ASCII text in the OEM code page.
 */
export function parseRegQueryPolicy(stdout: string): { ok: true; json: string } | { ok: false; error: string } {
  const lines = stdout.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = /^\s+Policy\s+(REG_\w+)\s?(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] !== "REG_SZ") return { ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value must be REG_SZ, not ${match[1]}.` };
    const json = [match[2] ?? "", ...lines.slice(index + 1)].join("\n").trim();
    return json ? { ok: true, json } : { ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value is empty.` };
  }
  return { ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value was not found.` };
}

/** .NET `RegistryValueKind` names and the `REG_*` names administrators know. */
const REGISTRY_KIND_NAMES: Readonly<Record<string, string>> = {
  String: "REG_SZ",
  ExpandString: "REG_EXPAND_SZ",
  MultiString: "REG_MULTI_SZ",
  DWord: "REG_DWORD",
  QWord: "REG_QWORD",
  Binary: "REG_BINARY",
  None: "REG_NONE",
  Unknown: "REG_NONE",
};

/** Registry hives the reader may open: the machine policy hive, and the user hive for live tests. */
export type WindowsPolicyHive = "HKLM" | "HKCU";

/** Splits `HKLM\...` or `HKCU\...` into the hive and the subkey; anything else is refused. */
export function splitWindowsPolicyKey(key: string): { hive: WindowsPolicyHive; subkey: string } | undefined {
  const match = /^(HKLM|HKCU)\\([^\u0000]+)$/u.exec(key);
  if (!match || match[2]!.split("\\").some((part) => part === "" || part === "..")) return undefined;
  return { hive: match[1] as WindowsPolicyHive, subkey: match[2]! };
}

/**
 * PowerShell (.NET registry API, 64-bit view) that prints one JSON line about the `Policy` value of
 * the key named by `ORVLET_POLICY_HIVE` and `ORVLET_POLICY_SUBKEY`: `{"present":false}` or
 * `{"present":true,"kind":"<RegistryValueKind>","utf8Base64":"..."}` (text values only). Base64 keeps
 * the value exact whatever the console code page, and line breaks stay inside the value.
 */
const WINDOWS_REGISTRY_READ_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$h=if($env:ORVLET_POLICY_HIVE -eq 'HKCU'){[Microsoft.Win32.RegistryHive]::CurrentUser}else{[Microsoft.Win32.RegistryHive]::LocalMachine}",
  "$b=[Microsoft.Win32.RegistryKey]::OpenBaseKey($h,[Microsoft.Win32.RegistryView]::Registry64)",
  "$k=$b.OpenSubKey($env:ORVLET_POLICY_SUBKEY)",
  `if($null -eq $k -or ($k.GetValueNames() -notcontains 'Policy')){'{"present":false}';exit 0}`,
  "$kind=$k.GetValueKind('Policy').ToString()",
  "$v=$k.GetValue('Policy',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  "$t=if($v -is [string]){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))}else{''}",
  `'{"present":true,"kind":"'+$kind+'","utf8Base64":"'+$t+'"}'`,
].join(";");

export function buildWindowsRegistryReadEncodedCommand(): string {
  return Buffer.from(WINDOWS_REGISTRY_READ_SCRIPT, "utf16le").toString("base64");
}

/** The exact `Policy` value from the registry read script's output; only a non-empty REG_SZ counts. */
export function parseWindowsRegistryRead(
  stdout: string,
): { present: false } | { present: true; ok: true; json: string } | { present: true; ok: false; error: string } {
  let parsed: { present?: unknown; kind?: unknown; utf8Base64?: unknown };
  try {
    parsed = JSON.parse(stdout.trim()) as typeof parsed;
  } catch {
    return { present: true, ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value could not be read exactly.` };
  }
  if (parsed.present === false) return { present: false };
  const kind = typeof parsed.kind === "string" ? parsed.kind : "Unknown";
  const regKind = REGISTRY_KIND_NAMES[kind] ?? "REG_NONE";
  if (regKind !== "REG_SZ") return { present: true, ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value must be REG_SZ, not ${regKind}.` };
  if (typeof parsed.utf8Base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/u.test(parsed.utf8Base64)) {
    return { present: true, ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value could not be read exactly.` };
  }
  const json = Buffer.from(parsed.utf8Base64, "base64").toString("utf8").trim();
  return json ? { present: true, ok: true, json } : { present: true, ok: false, error: `The ${WINDOWS_POLICY_VALUE} registry value is empty.` };
}

export function managedPolicyRegistryConflictError(filePaths: readonly string[]): string {
  return `A registry policy (${WINDOWS_POLICY_KEY}\\${WINDOWS_POLICY_VALUE}) and a policy file (${filePaths.join(", ")}) are both installed. Orvlet does not merge policy sources: remove one.`;
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** ADMX and ADML (en-US) for one machine policy that writes the `Policy` REG_SZ JSON text. */
export function buildWindowsPolicyTemplates(): { admx: string; adml: string } {
  const admx = `<?xml version="1.0" encoding="utf-8"?>
<policyDefinitions revision="1.0" schemaVersion="1.0">
  <policyNamespaces>
    <target prefix="orvlet" namespace="Orvlet.Policies.Orvlet" />
    <using prefix="windows" namespace="Microsoft.Policies.Windows" />
  </policyNamespaces>
  <resources minRequiredRevision="1.0" />
  <categories>
    <category name="Orvlet" displayName="$(string.Orvlet)" />
  </categories>
  <policies>
    <policy name="ManagedPolicy" class="Machine" displayName="$(string.ManagedPolicy)" explainText="$(string.ManagedPolicy_Explain)" presentation="$(presentation.ManagedPolicy)" key="${xmlEscape(WINDOWS_POLICY_KEY.replace(/^HKLM\\/, ""))}">
      <parentCategory ref="Orvlet" />
      <supportedOn ref="windows:SUPPORTED_Windows_10_0" />
      <elements>
        <text id="PolicyJson" valueName="${WINDOWS_POLICY_VALUE}" required="true" maxLength="1000000" />
      </elements>
    </policy>
  </policies>
</policyDefinitions>
`;
  const explain = "Set the administrator policy as one JSON document with the keys settings (the managed-settings document) and requirements (the managed-requirements document). Orvlet does not merge sources: if a policy file exists in %ProgramData%\\Orvlet as well, Orvlet refuses to start. Check a document with: orvlet policy check <file>.";
  const adml = `<?xml version="1.0" encoding="utf-8"?>
<policyDefinitionResources revision="1.0" schemaVersion="1.0">
  <displayName>Orvlet</displayName>
  <description>Administrator policy for Orvlet</description>
  <resources>
    <stringTable>
      <string id="Orvlet">Orvlet</string>
      <string id="ManagedPolicy">Administrator policy (JSON)</string>
      <string id="ManagedPolicy_Explain">${xmlEscape(explain)}</string>
    </stringTable>
    <presentationTable>
      <presentation id="ManagedPolicy">
        <textBox refId="PolicyJson"><label>Policy JSON:</label></textBox>
      </presentation>
    </presentationTable>
  </resources>
</policyDefinitionResources>
`;
  return { admx, adml };
}
