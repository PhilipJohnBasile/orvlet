/** Official native Zig CLI bundles, pinned to reviewed source and published asset digests. */
import { copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { PlannedStep } from "./managedEngineBuildPlan.js";
import { sha256File } from "./managedEngineFileHash.js";
import { retainOllamaNotices } from "./managedOllamaNotices.js";
import { sealOmlxTree } from "./managedOmlxTree.js";

export function mlxServeSteps(revision: ManagedEngineRevision, root: string): PlannedStep[] {
  if (!revision.artifact) throw new Error("The native mlx-serve revision has no reviewed release artifact.");
  const archive = join(root, "release.tar.gz");
  return [
    { label: "Download the official native CLI release bundle", argv: ["/usr/bin/curl", "--fail", "--location", "--proto", "=https,file", "--proto-redir", "=https", "--output", archive, revision.artifact.url], cwd: root, network: true, check: "mlxserve-digest" },
    { label: "Validate bounded archive paths", argv: ["/usr/bin/tar", "-tzf", archive], cwd: root, network: false, check: "mlxserve-paths" },
    { label: "Refuse archive links and special entries", argv: ["/usr/bin/tar", "-tvzf", archive], cwd: root, network: false, check: "mlxserve-types" },
    { label: "Extract into the private build only", argv: ["/usr/bin/tar", "-xzf", archive, "--no-same-owner", "-C", join(root, "payload")], cwd: root, network: false },
    { label: "Check the native server version", argv: [join(root, "bin", "mlx-serve"), "--version"], cwd: root, network: false, check: "mlxserve-version" },
  ];
}
export function validateMlxServeArchiveListing(output: string, types: boolean): void {
  const lines = output.trim().split("\n");
  if (!output.trim() || lines.length > 10000 || output.length >= 60 * 1024) throw new Error("Native release archive exceeds its bounded listing limit.");
  for (const line of lines) {
    if (types) {
      if (!/^[-d][rwxStTs-]{9}\s/u.test(line)) throw new Error("Native release archive contains a link or special entry.");
    } else {
      const name = line.replace(/^\.\//u, "").replace(/\/$/u, "");
      if (!name || !name.startsWith("mlx-serve-macos-arm64") || name.includes("\\") || /[\u0000-\u001f]/u.test(name)
        || name.split("/").some(part => !part || part === "." || part === "..")
        || name.split("/")[0] !== "mlx-serve-macos-arm64") throw new Error("Native release archive names an unsafe path.");
    }
  }
}
export async function checkMlxServeDigest(root: string, revision: ManagedEngineRevision): Promise<void> {
  if (!revision.artifact || await sha256File(join(root, "release.tar.gz")) !== revision.artifact.sha256) throw new Error("The native release bundle does not match its reviewed SHA-256; nothing was installed.");
}
export async function collectMlxServe(root: string): Promise<void> {
  const payload = join(root, "payload", "mlx-serve-macos-arm64");
  await mkdir(join(root, "bin"));
  await rename(join(payload, "mlx-serve"), join(root, "bin", "mlx-serve"));
  await rename(join(payload, "lib"), join(root, "bin", "lib"));
  for (const name of ["LICENSE", "LICENSE-APACHE-2.0", "NOTICE"]) await copyFile(join(payload, name), join(root, name));
}
export async function finishMlxServe(root: string, revision: string): Promise<string> {
  await retainOllamaNotices(root, revision, "payload");
  for (const name of ["src", "payload", "release.tar.gz"]) await rm(join(root, name), { recursive: true, force: true });
  return sealOmlxTree(root);
}
