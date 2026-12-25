// Install one verified gallery entry (specs/oci-model-gallery.md). Every blob is hashed while it
// streams into a private staging folder; nothing is installed unless every file verified.
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fetchVerifiedGallery, type FetchGalleryOptions, type GalleryEntry, type VerifiedGallery } from "./gallery.js";
import { OciRegistryClient, TITLE, type OciDescriptor } from "./oci-client.js";
import { GalleryError, registryBaseUrl, type GalleryPolicy } from "./policy.js";

const COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

export interface PulledEntry {
  gallery: VerifiedGallery;
  entry: GalleryEntry;
  modelManifestDigest: string;
  installedAt: string;
  files: { path: string; digest: string; size: number }[];
}

function layerPath(layer: OciDescriptor): string {
  const title = layer.annotations?.[TITLE];
  if (typeof title !== "string" || title.length > 1024) throw new GalleryError("entry_invalid", `Layer ${layer.digest} has no ${TITLE} annotation.`);
  const parts = title.split("/");
  if (parts.some((part) => !COMPONENT.test(part) || part === "." || part === ".." || part === ".orvlet-gallery.json")) {
    throw new GalleryError("entry_invalid", `Layer title ${JSON.stringify(title)} is not a safe relative path.`);
  }
  return title;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function pullGalleryEntry(policy: GalleryPolicy, name: string, dest: string, options: FetchGalleryOptions): Promise<PulledEntry> {
  const gallery = await fetchVerifiedGallery(policy, options);
  const entry = gallery.entries.find((candidate) => candidate.name === name);
  if (!entry) throw new GalleryError("entry_invalid", `The verified gallery has no entry ${name}.`);
  if (policy.revokedDigests.includes(entry.manifestDigest)) throw new GalleryError("revoked", `Model manifest ${entry.manifestDigest} is revoked by the policy.`);
  const target = join(dest, ...entry.name.split("/"));
  if (await exists(target)) throw new GalleryError("install_refused", `${target} already exists; it is not overwritten or merged.`);
  const client = new OciRegistryClient(registryBaseUrl(policy), options.fetchImpl);
  const manifest = await client.manifest(entry.repository, entry.manifestDigest, `Model ${entry.name}`);
  const files = manifest.layers.map((layer) => {
    if (policy.revokedDigests.includes(layer.digest)) throw new GalleryError("revoked", `Model blob ${layer.digest} is revoked by the policy.`);
    return { layer, path: layerPath(layer) };
  });
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    if (seen.has(key)) throw new GalleryError("entry_invalid", `Model ${entry.name} lists ${file.path} twice.`);
    seen.add(key);
  }
  if (entry.format === "gguf" && !files.some((file) => !file.path.includes("/") && file.path.toLowerCase().endsWith(".gguf"))) {
    throw new GalleryError("entry_invalid", `GGUF entry ${entry.name} has no top-level .gguf file.`);
  }
  await mkdir(dest, { recursive: true });
  const staging = join(dest, `.orvlet-gallery-staging-${randomBytes(8).toString("hex")}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    for (const file of files) {
      const path = join(staging, ...file.path.split("/"));
      await mkdir(dirname(path), { recursive: true });
      await client.blobToFile(entry.repository, file.layer, path, `Model file ${file.path}`);
    }
    const installedAt = (options.now ?? (() => new Date()))().toISOString();
    const record = {
      version: 1,
      object: "orvlet.oci-gallery-install",
      registry: policy.registry,
      galleryRepository: policy.repository,
      galleryDigest: gallery.manifestDigest,
      gallerySource: gallery.source,
      policySha256: gallery.policySha256,
      publisher: gallery.publisher,
      entry,
      modelManifestDigest: manifest.digest,
      files: files.map((file) => ({ path: file.path, digest: file.layer.digest, size: file.layer.size })),
      installedAt,
    };
    await writeFile(join(staging, ".orvlet-gallery.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o644 });
    await mkdir(dirname(target), { recursive: true });
    if (await exists(target)) throw new GalleryError("install_refused", `${target} appeared during the pull; it is not overwritten.`);
    await chmod(staging, 0o755);
    await rename(staging, target);
    return { gallery, entry, modelManifestDigest: manifest.digest, installedAt, files: record.files };
  } catch (error) {
    // Only the staging folder this pull created is removed; existing user files are never touched.
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
