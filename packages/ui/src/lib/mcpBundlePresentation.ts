import {
  validateMcpBundleUserConfig,
  type McpBundleCompatibility,
  type McpBundleInspection,
  type McpBundleSignature,
  type McpBundleUserConfigField,
  type McpBundleUserConfigValue,
} from "@orvlet/shared";

/** How the install dialog describes a bundle signature (specs/mcp-bundles.md). */
export function describeMcpBundleSignature(signature: McpBundleSignature): {
  label: string;
  detail: string;
  tone: "green" | "amber" | "red";
} {
  const publisher = signature.publisher ?? "an unknown publisher";
  switch (signature.status) {
    case "signed":
      return {
        label: `Signed by ${publisher}`,
        detail: `Certificate issued by ${signature.issuer ?? "a trusted authority"}; the bundle is unchanged since it was signed.`,
        tone: "green",
      };
    case "self-signed":
      return {
        label: `Self-signed by ${publisher}`,
        detail: "The bundle is unchanged since it was signed, but nobody vouches for the publisher's identity.",
        tone: "amber",
      };
    case "untrusted":
      return {
        label: `Signed by ${publisher}, not trusted`,
        detail: signature.reason ?? "The certificate does not chain to a trusted authority.",
        tone: "amber",
      };
    case "invalid":
      return {
        label: "Invalid signature",
        detail: `${signature.reason ?? "The signature does not verify."} The bundle may have been modified; it cannot be installed.`,
        tone: "red",
      };
    default:
      return {
        label: "Unsigned",
        detail: "The publisher cannot be verified. Install only bundles from sources you trust.",
        tone: "amber",
      };
  }
}

/** Warning for an update signed differently from the installed bundle; `null` otherwise. */
export function describeMcpBundleSignerChange(inspection: McpBundleInspection): string | null {
  const change = inspection.existing?.signerChanged;
  if (!change) return null;
  const before = describeMcpBundleSignature(change.previous).label;
  const after = describeMcpBundleSignature(inspection.signature).label;
  return `This update is signed differently from the installed version (before: ${before}; now: ${after}). Stored secrets are not carried over: enter them again only if you trust the new publisher. Secrets you leave empty are removed.`;
}

export function describeMcpBundleRuntime(compatibility: McpBundleCompatibility): string {
  const runtime = compatibility.runtime;
  if (runtime.required === "none") return "Self-contained binary (no runtime needed).";
  const selected = runtime.selected;
  const labels = { node: "Node.js", python: "Python", uv: "uv" } as const;
  const requirement = `${labels[runtime.required]}${runtime.range ? ` ${runtime.range}` : ""}`;
  if (!selected) return `Needs ${requirement}; not found.`;
  const source = selected.source === "built-in" ? "Orvlet's built-in Node.js" : selected.command;
  return `Needs ${requirement}; will use ${source}${selected.version ? ` (${selected.version})` : ""}.`;
}

export interface McpBundleFormState {
  values: Record<string, McpBundleUserConfigValue | string>;
  secrets: Record<string, string>;
}

/** Initial form values: previous values on update, otherwise the manifest defaults. */
export function initialMcpBundleFormState(inspection: McpBundleInspection): McpBundleFormState {
  const values: McpBundleFormState["values"] = {};
  for (const field of inspection.userConfig) {
    if (field.sensitive) continue;
    const previous = inspection.existing?.values[field.key];
    const value = previous ?? field.defaultValue;
    if (value === undefined) {
      values[field.key] = field.type === "boolean" ? false : field.multiple ? [] : "";
    } else if (field.type === "number") {
      values[field.key] = String(value);
    } else {
      values[field.key] = value;
    }
  }
  return { values, secrets: {} };
}

function toSubmittedValue(field: McpBundleUserConfigField, value: McpBundleUserConfigValue | string | undefined) {
  if (value === undefined) return undefined;
  if (field.type === "number" && typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? undefined : Number(trimmed);
  }
  return value;
}

/**
 * Validates the form with the same rules the Host applies and returns the install payload.
 * Empty secrets are left out, which keeps a stored secret on update.
 */
export function buildMcpBundleInstallPayload(
  inspection: McpBundleInspection,
  form: McpBundleFormState,
): { values: Record<string, McpBundleUserConfigValue>; secrets: Record<string, string>; errors: Record<string, string> } {
  const values: Record<string, McpBundleUserConfigValue> = {};
  for (const field of inspection.userConfig) {
    if (field.sensitive) continue;
    const submitted = toSubmittedValue(field, form.values[field.key]);
    if (submitted !== undefined) values[field.key] = submitted;
  }
  const secrets = Object.fromEntries(
    Object.entries(form.secrets).filter(([, value]) => value.trim() !== ""),
  );
  const result = validateMcpBundleUserConfig({
    fields: inspection.userConfig,
    values,
    secrets,
    storedSecretKeys: inspection.existing?.secretKeys ?? [],
  });
  return { values: result.values, secrets, errors: result.errors };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
