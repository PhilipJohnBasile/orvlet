/**
 * Portable connection profiles (specs/remote-files.md): plain bundles never carry passwords;
 * encrypted bundles use AES-256-GCM with a PBKDF2-SHA256 key (async, 600,000 iterations).
 */
import { createCipheriv, createDecipheriv, pbkdf2, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
  portableProfilesBundleSchema,
  remoteFilesEndpointSchema,
  type PortableProfilesBundle,
  type PortableProfilesPlain,
  type RemoteFilesEndpoint,
} from "@orvlet/shared";

const pbkdf2Async = promisify(pbkdf2);
export const PROFILE_KDF_ITERATIONS = 600_000;
export const MIN_PROFILE_PASSWORD_LENGTH = 8;

export async function encodeProfileBundle(
  endpoints: RemoteFilesEndpoint[],
  options: { password?: string; passwords?: Record<string, string> } = {},
): Promise<PortableProfilesBundle> {
  const base = {
    format: "orvlet-connection-profiles" as const,
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    count: endpoints.length,
  };
  if (options.password === undefined) {
    return { ...base, encrypted: false, endpoints: endpoints.map((endpoint) => ({ ...endpoint })) };
  }
  if (options.password.length < MIN_PROFILE_PASSWORD_LENGTH) {
    throw new Error(`The export password needs at least ${MIN_PROFILE_PASSWORD_LENGTH} characters.`);
  }
  const ids = new Set(endpoints.map((endpoint) => endpoint.id));
  const passwords = Object.fromEntries(Object.entries(options.passwords ?? {}).filter(([id, value]) => ids.has(id) && value));
  const plain: PortableProfilesPlain = { endpoints, ...(Object.keys(passwords).length > 0 ? { passwords } : {}) };
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await pbkdf2Async(options.password, salt, PROFILE_KDF_ITERATIONS, 32, "sha256");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  // The public header is authenticated too, so the count or version cannot be altered unnoticed.
  cipher.setAAD(Buffer.from(`${base.format}:${base.version}:${base.count}`));
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), "utf8"), cipher.final()]);
  return {
    ...base,
    encrypted: true,
    kdf: { name: "pbkdf2-sha256", iterations: PROFILE_KDF_ITERATIONS, saltBase64: salt.toString("base64") },
    cipher: { name: "aes-256-gcm", ivBase64: iv.toString("base64"), tagBase64: cipher.getAuthTag().toString("base64"), dataBase64: data.toString("base64") },
  };
}

function validateEndpoints(values: unknown[]): RemoteFilesEndpoint[] {
  return values.map((value, index) => {
    const parsed = remoteFilesEndpointSchema.safeParse(value);
    if (!parsed.success) throw new Error(`Profile ${index + 1} is not valid: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    // Agent forwarding is never imported (specs/remote-files.md, "Untrusted servers").
    const { forwardAgent: _forwardAgent, forwardAgentSource: _forwardAgentSource, ...endpoint } = parsed.data as RemoteFilesEndpoint;
    return endpoint;
  });
}

export async function decodeProfileBundle(
  raw: unknown,
  password?: string,
): Promise<{ endpoints: RemoteFilesEndpoint[]; passwords: Record<string, string> }> {
  const parsed = portableProfilesBundleSchema.safeParse(raw);
  if (!parsed.success) throw new Error("This is not an Orvlet connection profiles file.");
  const bundle = parsed.data;
  if (!bundle.encrypted) {
    return { endpoints: validateEndpoints(bundle.endpoints ?? []), passwords: {} };
  }
  if (!bundle.kdf || !bundle.cipher) throw new Error("The encrypted profiles file is incomplete.");
  if (!password) throw new Error("This profiles file is encrypted; enter its password.");
  const tag = Buffer.from(bundle.cipher.tagBase64, "base64");
  const iv = Buffer.from(bundle.cipher.ivBase64, "base64");
  // Full-length GCM tag and IV only; a truncated tag would weaken authentication.
  if (tag.length !== 16 || iv.length !== 12) throw new Error("Wrong password, or the profiles file was modified.");
  const key = await pbkdf2Async(password, Buffer.from(bundle.kdf.saltBase64, "base64"), bundle.kdf.iterations, 32, "sha256");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`${bundle.format}:${bundle.version}:${bundle.count}`));
  decipher.setAuthTag(tag);
  let text: string;
  try {
    text = Buffer.concat([decipher.update(Buffer.from(bundle.cipher.dataBase64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Wrong password, or the profiles file was modified.");
  }
  const plain = JSON.parse(text) as PortableProfilesPlain;
  const endpoints = validateEndpoints(Array.isArray(plain.endpoints) ? plain.endpoints : []);
  const passwords: Record<string, string> = {};
  for (const [id, value] of Object.entries(plain.passwords ?? {})) {
    if (typeof value === "string" && endpoints.some((endpoint) => endpoint.id === id)) passwords[id] = value;
  }
  return { endpoints, passwords };
}
