/**
 * Signed model bundles (row 2817, specs/model-studio-bundle-row2817.md): Ed25519 signing key kept in the
 * training data folder (0600), bundle writing into a folder or a registry folder (which may be a LAN share), and
 * import that re-hashes every staged file and verifies the signature before the model appears in the library.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  STUDIO_BUNDLE_FORMAT,
  STUDIO_BUNDLE_SUFFIX,
  STUDIO_REGISTRY_INDEX,
  canonicalManifestJson,
  studioBundleManifestSchema,
  type BundleInspection,
  type BundleResult,
  type RegistryEntry,
  type StudioBundleManifest,
} from "@orvlet/shared/train-and-export";
import { sha256File } from "./trainingData.js";

type BundleFile = StudioBundleManifest["files"][number];
const registrySchema = z.object({ version: z.literal(1), entries: z.array(z.object({ name: z.string(), kind: z.enum(["adapter", "model", "route", "overlay"]), bundle: z.string(), signerFingerprint: z.string(), files: z.number(), bytes: z.number(), publishedAt: z.number() })) });
const trustSchema = z.object({ version: z.literal(1), fingerprints: z.array(z.string().regex(/^[0-9a-f]{64}$/u)) });

export interface BundleSourceFile { readonly relative: string; readonly absolute: string; readonly role: BundleFile["role"] }
export interface GeneratedFile { readonly relative: string; readonly content: string; readonly role: BundleFile["role"] }

const atomicWrite = async (path: string, text: string, mode = 0o644) => {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.partial`;
  await writeFile(temporary, text, { mode });
  await rename(temporary, path);
};

async function walk(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await walk(root, relative)));
    else if (entry.isFile()) out.push(relative);
    else throw new Error(`${relative} is a link or special file; bundles hold regular files only.`);
  }
  return out;
}

export class StudioBundles {
  constructor(private readonly deps: { readonly root: string; readonly now: () => number }) {}

  private get keyFile() { return join(this.deps.root, "signing-key.json"); }
  private get trustFile() { return join(this.deps.root, "trusted-signers.json"); }

  /** The local signing key, created on first use. The private key never leaves this file. */
  async signer(): Promise<{ publicKeyDer: string; fingerprint: string; privatePem: string }> {
    try {
      const saved = JSON.parse(await readFile(this.keyFile, "utf8")) as { privatePem: string };
      const key = createPrivateKey(saved.privatePem);
      const der = createPublicKey(key).export({ type: "spki", format: "der" });
      return { publicKeyDer: der.toString("base64"), fingerprint: createHash("sha256").update(der).digest("hex"), privatePem: saved.privatePem };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const { privateKey } = generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    await atomicWrite(this.keyFile, JSON.stringify({ privatePem }), 0o600);
    return this.signer();
  }

  async trusted(): Promise<string[]> {
    try { return trustSchema.parse(JSON.parse(await readFile(this.trustFile, "utf8"))).fingerprints; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async trust(fingerprint: string) {
    const all = await this.trusted();
    if (!all.includes(fingerprint)) await atomicWrite(this.trustFile, JSON.stringify({ version: 1, fingerprints: [...all, fingerprint] }), 0o600);
  }

  /** Writes `<destination>/<name>.orvlet-model` (or `<registry>/bundles/...` plus an index entry). */
  async publish(input: {
    kind: "adapter" | "model" | "route" | "overlay"; name: string; baseModel?: string; files: readonly BundleSourceFile[]; generated: readonly GeneratedFile[]; omitted: readonly string[];
    destination: { kind: "folder" | "registry"; path: string };
  }): Promise<BundleResult> {
    const directory = input.destination.kind === "registry" ? join(input.destination.path, "bundles") : input.destination.path;
    if (!(await stat(input.destination.path).then((info) => info.isDirectory(), () => false))) throw new Error(`${input.destination.path} is not a folder.`);
    const folderName = `${input.name.replace(/[^A-Za-z0-9._-]/gu, "-")}${STUDIO_BUNDLE_SUFFIX}`;
    const final = join(directory, folderName);
    if (await stat(final).then(() => true, () => false)) throw new Error(`${final} already exists; choose another destination or remove it first.`);
    await mkdir(directory, { recursive: true });
    const staging = join(directory, `.partial-${randomUUID()}`);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      const entries: BundleFile[] = [];
      for (const file of input.files) {
        const target = join(staging, file.relative);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(file.absolute, target);
        entries.push({ path: file.relative, role: file.role, bytes: (await stat(target)).size, sha256: await sha256File(target) });
      }
      for (const file of input.generated) {
        const target = join(staging, file.relative);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.content);
        entries.push({ path: file.relative, role: file.role, bytes: Buffer.byteLength(file.content), sha256: createHash("sha256").update(file.content).digest("hex") });
      }
      const signer = await this.signer();
      const manifest = studioBundleManifestSchema.parse({
        format: STUDIO_BUNDLE_FORMAT, version: 1, kind: input.kind, name: input.name, ...(input.baseModel ? { baseModel: input.baseModel } : {}), createdAt: this.deps.now(),
        files: entries, omitted: [...input.omitted], signer: { algorithm: "ed25519", publicKey: signer.publicKeyDer, fingerprint: signer.fingerprint },
      });
      const signature = sign(null, Buffer.from(canonicalManifestJson(manifest)), createPrivateKey(signer.privatePem)).toString("base64");
      await writeFile(join(staging, "bundle.json"), JSON.stringify(manifest, null, 1));
      await writeFile(join(staging, "bundle.sig"), signature);
      await rename(staging, final);
      const bytes = entries.reduce((total, file) => total + file.bytes, 0);
      if (input.destination.kind === "registry") await this.indexRegistry(input.destination.path, { name: input.name, kind: input.kind, bundle: `bundles/${folderName}`, signerFingerprint: signer.fingerprint, files: entries.length, bytes, publishedAt: this.deps.now() });
      return { path: final, files: entries.length, bytes, signerFingerprint: signer.fingerprint, kind: input.kind, name: input.name, omitted: manifest.omitted };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  private async readRegistry(path: string) {
    try { return registrySchema.parse(JSON.parse(await readFile(join(path, STUDIO_REGISTRY_INDEX), "utf8"))); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1 as const, entries: [] };
      throw error;
    }
  }
  private async indexRegistry(path: string, entry: RegistryEntry) {
    const registry = await this.readRegistry(path);
    await atomicWrite(join(path, STUDIO_REGISTRY_INDEX), JSON.stringify({ version: 1, entries: [...registry.entries.filter((item) => item.bundle !== entry.bundle), entry] }, null, 1));
  }
  async listRegistry(path: string): Promise<RegistryEntry[]> { return (await this.readRegistry(path)).entries; }

  /** Re-hashes every file and verifies the signature; never writes anything. */
  async inspect(path: string): Promise<BundleInspection> {
    const problems: string[] = [];
    let manifest: StudioBundleManifest | undefined;
    try { manifest = studioBundleManifestSchema.parse(JSON.parse(await readFile(join(path, "bundle.json"), "utf8"))); } catch { problems.push("bundle.json is missing or not a valid manifest."); }
    if (!manifest) return { path, ok: false, problems, signerTrusted: false, files: 0, bytes: 0 };
    const der = Buffer.from(manifest.signer.publicKey, "base64");
    if (createHash("sha256").update(der).digest("hex") !== manifest.signer.fingerprint) problems.push("The signer's fingerprint does not match its public key.");
    try {
      const signature = Buffer.from((await readFile(join(path, "bundle.sig"), "utf8")).trim(), "base64");
      if (!verify(null, Buffer.from(canonicalManifestJson(manifest)), createPublicKey({ key: der, format: "der", type: "spki" }), signature)) problems.push("The signature does not match the manifest: it was changed after signing or signed by another key.");
    } catch { problems.push("bundle.sig is missing or unreadable."); }
    const present = new Set((await walk(path).catch(() => [])).filter((file) => file !== "bundle.json" && file !== "bundle.sig"));
    for (const file of manifest.files) {
      if (!present.delete(file.path)) { problems.push(`${file.path} is listed in the manifest but missing.`); continue; }
      const full = join(path, file.path);
      if ((await stat(full)).size !== file.bytes || (await sha256File(full)) !== file.sha256) problems.push(`${file.path} does not match its recorded SHA-256.`);
    }
    for (const extra of present) problems.push(`${extra} is in the bundle but not in the manifest.`);
    const trusted = (await this.trusted()).includes(manifest.signer.fingerprint) || manifest.signer.fingerprint === (await this.signer()).fingerprint;
    return { path, ok: problems.length === 0, manifest, problems, signerFingerprint: manifest.signer.fingerprint, signerTrusted: trusted, files: manifest.files.length, bytes: manifest.files.reduce((total, file) => total + file.bytes, 0) };
  }

  /** Stages a verified bundle, re-verifies the staged copy, then moves it into the library. */
  async importBundle(input: { path: string; trustSigner: boolean; adaptersRoot: string; modelsDirectory: string; adapterIdOf: (recordJson: string) => string }): Promise<BundleResult> {
    const inspection = await this.inspect(input.path);
    if (!inspection.ok || !inspection.manifest) throw new Error(`The bundle was not imported: ${inspection.problems.join(" ")}`);
    const manifest = inspection.manifest;
    if (!inspection.signerTrusted) {
      if (!input.trustSigner) throw new Error(`The bundle is signed by an unknown signer (${manifest.signer.fingerprint.slice(0, 16)}…). Confirm that you trust it to import.`);
      await this.trust(manifest.signer.fingerprint);
    }
    if (manifest.kind === "route" || manifest.kind === "overlay") throw new Error(`This bundle is ${manifest.kind === "route" ? "a route (experts plus a router)" : "a direction overlay"}. Inspect it here; it is not imported into the model library.`);
    const prefix = manifest.kind === "adapter" ? "adapter/" : "model/";
    const payload = manifest.files.filter((file) => file.path.startsWith(prefix));
    if (payload.length === 0) throw new Error(`The bundle holds no ${prefix}files to import.`);
    const parent = manifest.kind === "adapter" ? input.adaptersRoot : input.modelsDirectory;
    await mkdir(parent, { recursive: true });
    const staging = join(parent, `.partial-import-${randomUUID()}`);
    try {
      await mkdir(staging, { recursive: true, mode: 0o700 });
      for (const file of payload) {
        const target = join(staging, file.path.slice(prefix.length));
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(input.path, file.path), target);
        if ((await sha256File(target)) !== file.sha256) throw new Error(`${file.path} changed while it was being copied; nothing was imported.`);
      }
      const name = manifest.kind === "adapter" ? input.adapterIdOf(await readFile(join(staging, ".orvlet-adapter.json"), "utf8")) : manifest.name.replace(/[^A-Za-z0-9._-]/gu, "-");
      const final = join(parent, name);
      if (await stat(final).then(() => true, () => false)) throw new Error(`${final} already exists; remove it or rename the bundle's model first.`);
      await rename(staging, final);
      return { path: input.path, files: payload.length, bytes: payload.reduce((total, file) => total + file.bytes, 0), signerFingerprint: manifest.signer.fingerprint, kind: manifest.kind, name: manifest.name, omitted: manifest.omitted, importedTo: final };
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }
}
