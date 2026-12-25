// `orvlet gallery` (specs/oci-model-gallery.md): verify a signed OCI model gallery against an explicit
// caller-selected policy, list it, pull one entry digest-verified, or sign a gallery manifest locally.
// A light command: no agent runtime, no built-in registry or catalog, and no retries.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultGalleryCacheRoot, fetchVerifiedGallery, type VerifiedGallery } from "./model-gallery/gallery.js";
import { GalleryError, parseGalleryPolicy } from "./model-gallery/policy.js";
import { pullGalleryEntry } from "./model-gallery/pull.js";
import { fingerprintOfPrivateKey, signGalleryManifest } from "./model-gallery/signature.js";

const USAGE = `Usage:
  orvlet gallery verify --policy <file> [--cache-dir <dir>] [--json]
  orvlet gallery list   --policy <file> [--cache-dir <dir>] [--json]
  orvlet gallery pull <publisher/model> --policy <file> --dest <models dir> [--cache-dir <dir>] [--json]
  orvlet gallery sign --key <private.pem> --identity <text> --registry <host[:port]>
                      --repository <name> --manifest-digest <sha256:...> [--issued-at <iso>]

The policy names the registry, repository, reference, allowed model repositories, publisher keys
and identities, and revocations. Nothing is trusted by default. Each request is one attempt.
A last-good gallery is used only after a transient network failure, under the same valid policy.
Exit codes: 0 verified, 1 refused, 2 usage.
`;

const EXIT_USAGE = 2;

export interface GalleryCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

const OPTIONS = {
  policy: { type: "string" },
  "cache-dir": { type: "string" },
  dest: { type: "string" },
  key: { type: "string" },
  identity: { type: "string" },
  registry: { type: "string" },
  repository: { type: "string" },
  "manifest-digest": { type: "string" },
  "issued-at": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function describe(gallery: VerifiedGallery): string {
  const lines = [
    `Verified gallery ${gallery.manifestDigest}`,
    `  source: ${gallery.source}${gallery.cachedAt ? ` (cached ${gallery.cachedAt})` : ""}`,
    `  publisher: ${gallery.publisher.identity} (${gallery.publisher.fingerprint})`,
    `  policy: ${gallery.policySha256}`,
    `  entries: ${gallery.entries.length}`,
  ];
  if (gallery.transientError) lines.push(`  live fetch failed: ${gallery.transientError}`);
  return `${lines.join("\n")}\n`;
}

export async function runGalleryCommand(context: GalleryCommandContext): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...context.argv], options: OPTIONS, allowPositionals: true });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { values, positionals } = parsed;
  const [action, name, extra] = positionals;
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : EXIT_USAGE;
  }
  const usage = (message: string) => {
    context.stderr.write(`${message}\n\n${USAGE}`);
    return EXIT_USAGE;
  };
  const json = values.json === true;
  try {
    if (action === "sign") {
      const fields = { identity: values.identity, registry: values.registry, repository: values.repository, manifestDigest: values["manifest-digest"] };
      if (!values.key || !fields.identity || !fields.registry || !fields.repository || !fields.manifestDigest || name) return usage("sign needs --key, --identity, --registry, --repository and --manifest-digest.");
      const pem = await readFile(resolve(context.cwd, values.key), "utf8");
      const issuedAt = values["issued-at"] ?? (context.now ?? (() => new Date()))().toISOString();
      context.stdout.write(signGalleryManifest(pem, { identity: fields.identity, registry: fields.registry, repository: fields.repository, manifestDigest: fields.manifestDigest, issuedAt }));
      context.stderr.write(`Signed with key fingerprint ${fingerprintOfPrivateKey(pem)}.\n`);
      return 0;
    }
    if (action !== "verify" && action !== "list" && action !== "pull") return usage(`Unknown gallery command: ${action}.`);
    if (!values.policy) return usage("Name the verification policy with --policy; nothing is trusted by default.");
    if (action === "pull" ? !name || extra : name) return usage(action === "pull" ? "Name one entry to pull." : `${action} takes no entry name.`);
    const policy = parseGalleryPolicy(await readFile(resolve(context.cwd, values.policy), "utf8"));
    const cacheRoot = values["cache-dir"] ? resolve(context.cwd, values["cache-dir"]) : defaultGalleryCacheRoot(context.env, context.env.HOME?.trim() || homedir());
    const options = { cacheRoot, ...(context.now ? { now: context.now } : {}), ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}) };
    if (action === "pull") {
      if (!values.dest) return usage("pull needs --dest <models dir>.");
      const pulled = await pullGalleryEntry(policy, name as string, resolve(context.cwd, values.dest), options);
      if (json) context.stdout.write(`${JSON.stringify({ ok: true, ...pulled })}\n`);
      else {
        context.stdout.write(describe(pulled.gallery));
        context.stdout.write(`Installed ${pulled.entry.name} (${pulled.modelManifestDigest}), ${pulled.files.length} verified file(s).\n`);
      }
      return 0;
    }
    const gallery = await fetchVerifiedGallery(policy, options);
    if (json) context.stdout.write(`${JSON.stringify({ ok: true, ...gallery })}\n`);
    else {
      context.stdout.write(describe(gallery));
      if (action === "list") for (const entry of gallery.entries) context.stdout.write(`${entry.name}\t${entry.format}\t${entry.repository}@${entry.manifestDigest}${entry.description ? `\t${entry.description}` : ""}\n`);
    }
    return 0;
  } catch (error) {
    if (error instanceof GalleryError) {
      if (json) context.stdout.write(`${JSON.stringify({ ok: false, code: error.code, message: error.message })}\n`);
      context.stderr.write(`orvlet gallery: refused (${error.code}): ${error.message}\n`);
      return 1;
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EACCES" || code === "EEXIST" || code === "ERR_OSSL_UNSUPPORTED" || error instanceof SyntaxError) {
      context.stderr.write(`orvlet gallery: ${(error as Error).message}\n`);
      return 1;
    }
    throw error;
  }
}
