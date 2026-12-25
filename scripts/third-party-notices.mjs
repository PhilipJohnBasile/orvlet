import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";

export const repositoryRoot = resolve(import.meta.dirname, "..");
export const noticesFileName = "THIRD-PARTY-NOTICES.md";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function readThirdPartyNotices(root = repositoryRoot) {
  // Development builds only read the generated notices; checking their freshness is the license
  // check's job, so editing a skill never blocks a build.
  return readFile(resolve(root, noticesFileName));
}

async function readPublicSourceExportManifest(root) {
  try {
    const raw = await readFile(resolve(root, "export-manifest.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.mode === "source" ? parsed : null;
  } catch {
    return null;
  }
}

function isExcludedInPublicSource(file) {
  return (
    file.startsWith("website/") ||
    /^tests\/fixtures\/.*(?:rows?[-_]?\d+|remote-control-phone-n1)/iu.test(file)
  );
}

export async function readVerifiedNotices(root = repositoryRoot, { requireComplete = false } = {}) {
  const manifest = JSON.parse(await readFile(resolve(root, "third-party/inventory.json"), "utf8"));
  if (manifest.schemaVersion !== 1) throw new Error("Unsupported third-party inventory");
  const bytes = await readThirdPartyNotices(root);
  if (hash(bytes) !== manifest.noticesSha256)
    throw new Error("Third-party notices changed; regenerate the inventory");
  const publicSourceManifest = await readPublicSourceExportManifest(root);
  const publicSource = publicSourceManifest !== null;
  // The public export removes private entries from some inputs and records the resulting hash.
  const transformed = new Map(
    (publicSourceManifest?.files ?? []).filter((entry) => entry.generatedOrTransformed).map((entry) => [entry.path, entry.sha256]),
  );
  for (const [file, expected] of Object.entries(manifest.inputs)) {
    let raw;
    try {
      raw = await readFile(resolve(root, file), "utf8");
    } catch (error) {
      if (publicSource && error && typeof error === "object" && error.code === "ENOENT" && isExcludedInPublicSource(file)) {
        continue;
      }
      throw error;
    }
    // Workspace text may have been checked out with CRLF line endings; hash it with LF so the
    // recorded hashes of original licenses and notices still match.
    const actualHash = hash(raw.replaceAll("\r\n", "\n"));
    if (actualHash !== expected) {
      if (transformed.get(file) === actualHash) continue;
      throw new Error(`Third-party input changed: ${file}. Run node scripts/licenses.mjs notices`);
    }
  }
  if (requireComplete && !Array.isArray(manifest.reviewRequired))
    throw new Error("Missing material review inventory; regenerate third-party notices");
  if (requireComplete && manifest.reviewRequired.length) {
    throw new Error(
      `Unresolved third-party material obligations:\n${manifest.reviewRequired.map((item) => `${item.id}: ${item.reason}`).join("\n")}`,
    );
  }
  return bytes;
}

export async function stageThirdPartyNotices(directory, root = repositoryRoot) {
  const bytes = await readThirdPartyNotices(root);
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, noticesFileName), bytes);
}

export async function readNodeNotices(version, root = repositoryRoot) {
  const normalized = version.replace(/^v/u, "");
  const sources = JSON.parse(
    await readFile(resolve(root, "third-party/runtime/sources.json"), "utf8"),
  );
  const source = sources.node.find((item) => item.version === normalized);
  if (!source) throw new Error(`Missing Node ${normalized} license provenance`);
  const bytes = await readFile(resolve(root, source.file));
  return { source, bytes };
}

export async function stageNodeNotices(directory, version, root = repositoryRoot) {
  const { source, bytes } = await readNodeNotices(version, root);
  await mkdir(directory, { recursive: true });
  // Always write the notices, also when a cached binary is reused: copying only bin/node would drop
  // the license terms of the libraries embedded in Node.
  await writeFile(resolve(directory, "LICENSE.node.txt"), bytes);
  await writeFile(resolve(directory, "NODE-SOURCES.json"), `${JSON.stringify(source, null, 2)}\n`);
  return resolve(directory, "LICENSE.node.txt");
}

export async function stageElectronNotices(extractedRoot, resources, version) {
  const directory = resolve(resources, "licenses/electron");
  const records = [];
  await mkdir(directory, { recursive: true });
  for (const name of ["LICENSE", "LICENSES.chromium.html"]) {
    let bytes;
    try {
      bytes = await readFile(resolve(extractedRoot, name));
    } catch (error) {
      if (name !== "LICENSE" || error.code !== "ENOENT") throw error;
      bytes = await readFile(resolve(extractedRoot, "LICENSE.electron.txt"));
    }
    if (name === "LICENSES.chromium.html") {
      const file = `${name}.gz`;
      const compressed = gzipSync(bytes, { level: 9 });
      await writeFile(resolve(directory, file), compressed);
      records.push({ file, sha256: hash(compressed), uncompressedSha256: hash(bytes) });
    } else {
      await writeFile(resolve(directory, name), bytes);
      records.push({ file: name, sha256: hash(bytes) });
    }
  }
  // Use the notices from the target platform's extracted Electron distribution, so a cross-build
  // never ships the build host's Electron license set.
  await writeFile(
    resolve(directory, "SOURCES.json"),
    `${JSON.stringify({ version, origin: "electron-builder target distribution", records }, null, 2)}\n`,
  );
}

export async function readNativeSearchNotices(root = repositoryRoot, { verify = false } = {}) {
  const inventoryPath = resolve(root, "third-party/native-search/sources.json");
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  // The original material is verified only when asked (notice generation); preparing the cache,
  // building and packaging do not treat the recorded input hashes as a gate.
  if (verify) {
    for (const [file, expected] of Object.entries(inventory.inputs)) {
      if (hash(await readFile(resolve(root, file))) !== expected)
        throw new Error(`Native license versions changed: ${file}`);
    }
  }
  const records = new Map();
  for (const component of inventory.components) {
    for (const notice of component.notices) {
      const bytes = await readFile(resolve(root, notice.file));
      const sha256 = hash(bytes);
      if (verify && sha256 !== notice.sha256)
        throw new Error(`Changed native notice: ${notice.file}`);
      const record = records.get(sha256) ?? { bytes, components: new Set() };
      record.components.add(`${component.id} ${component.version ?? ""}`.trim());
      records.set(sha256, record);
    }
  }
  const parts = [
    "NATIVE SEARCH THIRD-PARTY NOTICES\n",
    inventory.scope,
    "Ripgrep is available under MIT or Unlicense. Zstd uses its BSD alternative. GCC runtime portions use GPL-3.0 with the GCC Runtime Library Exception 3.1. These component licenses do not relicense the application.",
    "Exact archive checksums, source URLs and notice hashes are recorded in SOURCES.json beside this file.",
  ];
  for (const record of records.values()) {
    parts.push(
      `\n===== ${[...record.components].join("; ")} =====\n`,
      record.bytes.toString("utf8"),
    );
  }
  return { inventory, bytes: Buffer.from(`${parts.join("\n\n")}\n`) };
}

/** The stage and the pre-signing verifier use the same archive and executable identities. */
export function nativeSearchSourceRecord(inventory, artifact, binary, { builtFromSource = false } = {}) {
  return JSON.stringify(
    {
      ...inventory,
      archiveChecksumScope:
        "The archives list records repository binary inputs. Repackaged outputs containing these notices have different archive checksums; the binary below identifies this distribution.",
      binary: {
        toolId: artifact.toolId,
        version: artifact.version,
        sha256: hash(binary),
        origin: builtFromSource ? "source-build" : "repository-archive",
        ...(!builtFromSource ? { sourceArchiveSha256: artifact.archiveSha256 } : {}),
      },
    },
    null,
    2,
  ) + "\n";
}

export async function stageNativeSearchNotices(
  plan,
  root = repositoryRoot,
  { builtFromSource = false } = {},
) {
  const { inventory, bytes } = await readNativeSearchNotices(root);
  for (const artifact of plan.artifacts) {
    const directory = dirname(artifact.binaryPath);
    // Rewrite the notices on a cache hit too, so an older cached binary never lacks its copyright material.
    await writeFile(resolve(directory, "THIRD-PARTY-NOTICES.txt"), bytes);
    await writeFile(
      resolve(directory, "SOURCES.json"),
      nativeSearchSourceRecord(inventory, artifact, await readFile(artifact.binaryPath), { builtFromSource }),
    );
  }
}

export function thirdPartyNoticesVitePlugin(root = repositoryRoot) {
  let base = "/";
  return {
    name: "orvlet-third-party-notices",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: noticesFileName,
        source: await readThirdPartyNotices(root),
      });
    },
    transformIndexHtml: {
      order: "post",
      handler: () => [
        {
          tag: "link",
          attrs: {
            rel: "license",
            href: `${base}${noticesFileName}`,
          },
          injectTo: "head",
        },
      ],
    },
  };
}
