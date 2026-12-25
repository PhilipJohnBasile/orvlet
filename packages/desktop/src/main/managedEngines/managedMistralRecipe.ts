/** Official native Metal release; validate the complete bounded tar before writing its payload. */
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import type { ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { ManagedEngineTools, PlannedStep } from "./managedEngineBuildPlan.js";
import { MISTRAL_NOTICE_COLLECTOR } from "./managedMistralNotices.js";
import { retainOllamaNotices } from "./managedOllamaNotices.js";
import { sealOmlxTree } from "./managedOmlxTree.js";

export function mistralSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  if (!revision.artifact) throw new Error("The mistral.rs release has no reviewed native Metal artifact.");
  return [
    { label: "Download the official native Metal release", argv: ["/usr/bin/curl", "--fail", "--location", "--proto", "=https,file", "--proto-redir", "=https", "--max-filesize", "67108864", "--output", join(root, "release.tar.gz"), revision.artifact.url], cwd: root, network: true, check: "mistral-archive" },
    { label: "Check exact native mistral.rs version", argv: [join(root, "bin", "mistralrs"), "--version"], cwd: root, network: false, check: "mistral-version" },
    { label: "Retain locked crate, Git dependency and Rust source license evidence (no compilation)", argv: [tools.python3 ?? "python3", "-I", "-B", "-c", MISTRAL_NOTICE_COLLECTOR], cwd: root, network: true },
  ];
}
export async function validateMistralArchive(archive: Buffer): Promise<Buffer> {
  if (archive.length > 64 * 1024 ** 2) throw new Error("mistral.rs archive exceeds the compressed limit.");
  const tar = await promisify(gunzip)(archive, { maxOutputLength: 192 * 1024 ** 2 });
  if (tar.length < 1536 || tar.length % 512) throw new Error("mistral.rs archive is truncated.");
  const header = tar.subarray(0, 512);
  const string = (start: number, length: number) => header.subarray(start, start + length).toString("ascii").replace(/\0.*$/su, "");
  const octal = (start: number, length: number) => {
    const value = string(start, length).trim();
    if (!/^[0-7]+$/u.test(value)) throw new Error("Invalid native archive numeric field.");
    return Number.parseInt(value, 8);
  };
  const expectedName = Buffer.alloc(100); expectedName.write("mistralrs");
  const checksum = [...header].reduce((sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value), 0);
  const size = octal(124, 12);
  const end = 512 + Math.ceil(size / 512) * 512;
  if (checksum !== octal(148, 8) || !header.subarray(0, 100).equals(expectedName) || string(157, 100) || string(345, 155)
    || ![0, 48].includes(header[156]!) || size < 1 || size > 180 * 1024 ** 2
    || end + 1024 > tar.length || tar.subarray(512 + size).some(byte => byte !== 0)) {
    throw new Error("mistral.rs archive must contain exactly one bounded regular mistralrs file and no links or additional entries.");
  }
  return tar.subarray(512, 512 + size);
}
export async function collectMistral(root: string, revision: ManagedEngineRevision): Promise<void> {
  if ((await stat(join(root, "release.tar.gz"))).size > 64 * 1024 ** 2) throw new Error("Native archive exceeds the compressed limit.");
  const archive = await readFile(join(root, "release.tar.gz"));
  if (!revision.artifact || createHash("sha256").update(archive).digest("hex") !== revision.artifact.sha256) throw new Error("mistral.rs release does not match its reviewed SHA-256.");
  const binary = await validateMistralArchive(archive);
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "mistralrs"), binary, { flag: "wx", mode: 0o700 });
  await chmod(join(root, "bin", "mistralrs"), 0o755);
}
export async function finishMistral(root: string, revision: string): Promise<string> {
  // The collector must finish successfully; empty or absent dependency evidence never seals a build.
  const evidence = JSON.parse(await readFile(join(root, "dependency-sources.json"), "utf8"));
  if (evidence.version !== 1 || !Array.isArray(evidence.gaps) || evidence.gaps.length || !evidence.sources?.length || !(await readFile(join(root, "DEPENDENCY-NOTICES.txt"))).length) throw new Error("Missing mistral.rs dependency notice evidence.");
  await mkdir(join(root, "dependency-evidence"));
  await copyFile(join(root, "DEPENDENCY-NOTICES.txt"), join(root, "dependency-evidence", "NOTICE"));
  await copyFile(join(root, "dependency-sources.json"), join(root, "dependency-evidence", "COPYRIGHT-SOURCES.json"));
  await retainOllamaNotices(root, revision, "dependency-evidence", { maxFileBytes: 32 * 1024 ** 2, maxBytes: 64 * 1024 ** 2 });
  await copyFile(join(root, "src", "LICENSE"), join(root, "LICENSE"));
  for (const name of ["src/.git", "home", "tmp", "cache", "release.tar.gz"]) await rm(join(root, name), { recursive: true, force: true });
  return sealOmlxTree(root);
}
