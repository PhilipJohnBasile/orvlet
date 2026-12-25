import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { decodeGitPathOutput } from "./repo/gitPathOutput.js";
import {
  gitLocalSuccess,
  type GitLocalRepository,
  type GitLocalRun,
} from "./gitLocalRepository.js";

export class UnsupportedConflictPreview extends Error {}

const supportedOptions = new Set([
  "merge.renames",
  "merge.renamelimit",
  "merge.directoryrenames",
  "merge.conflictstyle",
  "merge.default",
  "diff.renames",
  "diff.renamelimit",
]);

/** Read effective merge policy without running configured merge/filter helpers. */
export async function readConflictPreviewPolicy(repository: GitLocalRepository) {
  const result = await repository.run(
    ["config", "--null", "--get-regexp", "^(merge|diff)\\."],
    65_536,
  );
  if (result.exitCode !== 1 || result.timedOut || result.outputTruncated)
    gitLocalSuccess(result, "reading merge configuration");
  const config: string[] = [];
  const records = result.stdout.split("\0");
  if (records.pop() !== "") throw new Error("Git returned incomplete merge configuration.");
  for (const record of records) {
    const split = record.indexOf("\n");
    if (split < 1) throw new Error("Git returned malformed merge configuration.");
    const key = record.slice(0, split).toLowerCase();
    const value = record.slice(split + 1);
    if (/^merge\..+\.driver$/u.test(key) && value.trim())
      throw new UnsupportedConflictPreview(
        "A custom merge driver is configured. Preview refuses to execute external helpers.",
      );
    if (key === "merge.renormalize" && !["false", "no", "off", "0"].includes(value.toLowerCase()))
      throw new UnsupportedConflictPreview(
        "Merge renormalization is enabled. Preview cannot run clean or smudge filters.",
      );
    if (key === "merge.default" && !["text", "binary", "union"].includes(value))
      throw new UnsupportedConflictPreview("The configured default merge driver is unsupported.");
    if (supportedOptions.has(key)) config.push("-c", `${key}=${value}`);
  }
  const externalPaths = [join(repository.commonDirectory, "info", "grafts")];
  for (const variable of ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"]) {
    const output = await repository.run(["var", variable]);
    // Hardened reads set GIT_ATTR_NOSYSTEM (specs/git-hardening.md): `git var GIT_ATTR_SYSTEM` then
    // exits 1 with no output, because Git reads no system attributes file at all.
    if (output.exitCode === 1 && output.stdout === "" && !output.timedOut) continue;
    gitLocalSuccess(
      output,
      "locating external Git attributes (this Git version must support git var)",
    );
    if (output.stdout) externalPaths.push(decodeGitPathOutput(output.stdout));
  }
  const info = await repository.run([
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/attributes",
  ]);
  gitLocalSuccess(info, "locating repository attributes");
  externalPaths.push(decodeGitPathOutput(info.stdout));
  const signatures: string[] = [];
  for (const path of externalPaths) {
    try {
      const entry = await stat(path, { bigint: true });
      if (entry.size > 0n)
        throw new UnsupportedConflictPreview(
          "External Git attributes or grafts are present. Preview supports committed attributes only.",
        );
      signatures.push(`${path}\0${entry.dev}\0${entry.ino}\0${entry.mtimeNs}\0${entry.size}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      signatures.push(`${path}\0missing`);
    }
  }
  const shallow = await repository.run(["rev-parse", "--is-shallow-repository"]);
  gitLocalSuccess(shallow, "checking complete commit history");
  if (shallow.stdout !== "false\n")
    throw new UnsupportedConflictPreview(
      "Shallow history cannot establish a complete merge base. Fetch history explicitly before previewing.",
    );
  return {
    config,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([config, signatures]))
      .digest("hex"),
  };
}

/** Unknown named attributes would otherwise silently fall back to text in isolated Git. */
export async function assertSupportedCommittedAttributes(
  run: GitLocalRun,
  head: string,
  target: string,
) {
  const paths = new Set<string>();
  for (const commit of [head, target]) {
    const tree = await run(["ls-tree", "-r", "-z", commit], 1024 * 1024);
    gitLocalSuccess(tree, "reading committed paths");
    if (tree.stdout && !tree.stdout.endsWith("\0"))
      throw new Error("Git returned incomplete committed paths.");
    for (const entry of tree.stdout.split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\t");
      if (separator < 1) throw new Error("Git returned malformed committed paths.");
      if (entry.startsWith("160000 "))
        throw new UnsupportedConflictPreview(
          "Submodule entries require separate repository histories. This preview supports the current repository's files only.",
        );
      paths.add(entry.slice(separator + 1));
    }
    if (paths.size > 10_000)
      throw new UnsupportedConflictPreview(
        "This preview exceeds the 10,000 committed-path attribute limit.",
      );
  }
  const all = [...paths];
  for (let start = 0; start < all.length; start += 100) {
    const attributes = await run(
      ["check-attr", `--source=${head}`, "-z", "merge", "--", ...all.slice(start, start + 100)],
      1024 * 1024,
    );
    gitLocalSuccess(attributes, "checking committed merge attributes");
    const fields = attributes.stdout.split("\0");
    if (fields.pop() !== "" || fields.length % 3 !== 0)
      throw new Error("Git returned incomplete merge attributes.");
    for (let index = 2; index < fields.length; index += 3) {
      if (!["set", "unset", "unspecified", "text", "binary", "union"].includes(fields[index]!))
        throw new UnsupportedConflictPreview(
          "Committed attributes name an unsupported merge driver. Preview refuses custom merge helpers.",
        );
    }
  }
}
