// Reads the user's web domain policy files (specs/web-domain-policy.md): the global
// `~/.orvlet/cli/web-domains.json` and the project's `<folder>/.orvlet/web-domains.json`. Read on
// every call (no cache); a file that exists but is invalid makes every request fail closed. An
// active restricted profile (specs/restricted-profile.md) adds its exclusive layer: only hosts with a
// web exception pass, whatever the user's own lists say.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileWebLayer } from "@orvlet/shared/restricted-profile";
import { loadRestrictedProfileState } from "@orvlet/shared/restricted-profile-node";
import {
  WEB_DOMAIN_POLICY_FILE_NAME,
  parseWebDomainPolicyText,
  type WebDomainPolicy,
  type WebDomainPolicyLayer,
  type WebDomainPolicyScope,
} from "@orvlet/shared/web-domain-policy";

export function globalWebDomainPolicyPath(home: string = homedir()): string {
  return join(home, ".orvlet", "cli", WEB_DOMAIN_POLICY_FILE_NAME);
}

export function projectWebDomainPolicyPath(projectFolder: string): string {
  return join(projectFolder, ".orvlet", WEB_DOMAIN_POLICY_FILE_NAME);
}

type LayerRead =
  | { kind: "missing" }
  | { kind: "layer"; layer: WebDomainPolicyLayer }
  | { kind: "invalid"; path: string; reason: string };

async function readLayer(path: string, scope: WebDomainPolicyScope): Promise<LayerRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "invalid", path, reason: `it could not be read (${code ?? "error"})` };
  }
  const parsed = parseWebDomainPolicyText(text);
  if (!parsed.ok) return { kind: "invalid", path, reason: parsed.error };
  return { kind: "layer", layer: { scope, ...parsed.lists } };
}

/** The lists that apply in a project folder (or only the global list without one). */
export async function loadWebDomainPolicy(input: {
  projectFolder?: string;
  home?: string;
}): Promise<WebDomainPolicy> {
  const restricted = await loadRestrictedProfileState({
    home: input.home ?? homedir(),
    managed: (await loadAdministratorRequirements()).requirements?.restrictedProfile ?? null,
  });
  const restrictedLayer = restrictedProfileWebLayer(restricted);
  const reads = await Promise.all([
    readLayer(globalWebDomainPolicyPath(input.home), "global"),
    input.projectFolder
      ? readLayer(projectWebDomainPolicyPath(input.projectFolder), "project")
      : Promise.resolve<LayerRead>({ kind: "missing" }),
  ]);
  const layers: WebDomainPolicyLayer[] = restrictedLayer ? [restrictedLayer] : [];
  for (const read of reads) {
    if (read.kind === "invalid") return { layers: [], invalid: { path: read.path, reason: read.reason } };
    if (read.kind === "layer") layers.push(read.layer);
  }
  return { layers };
}
