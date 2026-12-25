// Host side of the sandbox certificate authority (specs/command-sandbox.md, "Sandbox certificate
// authority"; ledger row 2710). The CA and its key stay on this Mac; install/rotate/remove change
// only the user's own keychain trust. Asynchronous I/O only.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { X509Certificate } from "node:crypto";
import {
  SANDBOX_CA_COMMON_NAME,
  SANDBOX_CA_VALID_DAYS,
  type SandboxCertificateAuthorityChange,
  type SandboxCertificateAuthorityStatus,
} from "@orvlet/shared/sandbox-ca";

const run = promisify(execFile);
const COMMAND_TIMEOUT_MS = 120_000;
const CERT_FILE = "ca.pem";
const KEY_FILE = "ca.key";
const META_FILE = "ca.json";

interface CaMeta {
  createdAt: number;
  commonName: string;
}

export type SandboxSecurityExec = (
  args: string[],
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export interface SandboxCertificateAuthorityOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Test seam: the folder holding ca.pem, ca.key and ca.json. */
  directory?: string;
  /** Test seam: the keychain that receives trust. */
  keychainPath?: string;
  /** Test seam: overrides `/usr/bin/security` so automated tests need no interactive macOS trust prompt. */
  execSecurity?: SandboxSecurityExec;
}

async function execSecurityWithEnv(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const result = await run("/usr/bin/security", args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean; code?: string | number };
    const stderr =
      failure.stderr?.trim() ||
      (failure.killed || failure.code === "ETIMEDOUT"
        ? "Authorization timed out waiting for macOS Keychain."
        : failure.message ?? "");
    return { ok: false, stdout: failure.stdout ?? "", stderr };
  }
}

function pemBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;
  for (const match of text.matchAll(pattern)) blocks.push(match[0]);
  return blocks;
}

function fingerprintOf(pem: string): string | null {
  try {
    return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
  } catch {
    return null;
  }
}

export function createSandboxCertificateAuthorityAccess(
  options: SandboxCertificateAuthorityOptions = {},
) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = env.HOME?.trim() || homedir();
  const directory =
    options.directory ??
    (env.ORVLET_SANDBOX_CA_DIR?.trim() || join(home, ".orvlet", "cli", "sandbox-ca"));
  const keychain =
    options.keychainPath ??
    (env.ORVLET_SANDBOX_CA_KEYCHAIN?.trim() ||
      join(home, "Library", "Keychains", "login.keychain-db"));
  const certificatePath = join(directory, CERT_FILE);
  const keyPath = join(directory, KEY_FILE);
  const metaPath = join(directory, META_FILE);
  const supported = platform === "darwin";
  const runSecurity = options.execSecurity ?? ((args: string[]) => execSecurityWithEnv(args, env));

  async function readCertificate(): Promise<string | null> {
    try {
      return await readFile(certificatePath, "utf8");
    } catch {
      return null;
    }
  }

  async function readMeta(): Promise<CaMeta | null> {
    try {
      return JSON.parse(await readFile(metaPath, "utf8")) as CaMeta;
    } catch {
      return null;
    }
  }

  async function isTrusted(fingerprint: string | null): Promise<boolean> {
    if (!supported || !fingerprint) return false;
    // find-certificate only proves the certificate is stored; verify-cert proves the user's trust
    // setting accepts it as a root (`-l`: the checked certificate is itself a CA).
    const verified = await runSecurity(["verify-cert", "-c", certificatePath, "-l", "-k", keychain, "-p", "basic"]);
    if (!verified.ok) return false;
    const found = await runSecurity(["find-certificate", "-a", "-c", SANDBOX_CA_COMMON_NAME, "-p", keychain]);
    return found.ok && pemBlocks(found.stdout).some((pem) => fingerprintOf(pem) === fingerprint);
  }

  async function statusOf(message?: string): Promise<SandboxCertificateAuthorityStatus> {
    if (!supported) {
      return {
        state: "unsupported",
        supported: false,
        trusted: false,
        keychain,
        message: "Sandbox certificate trust is managed on macOS only.",
      };
    }
    const pem = await readCertificate();
    if (!pem) {
      return { state: "absent", supported: true, trusted: false, keychain, ...(message ? { message } : {}) };
    }
    const fingerprint = fingerprintOf(pem);
    const certificate = fingerprint ? new X509Certificate(pem) : null;
    const commonName = certificate?.subject.split("\n").find((line) => line.startsWith("CN="))?.slice(3);
    const trusted = await isTrusted(fingerprint);
    return {
      state: trusted ? "trusted" : "present",
      supported: true,
      certificatePath,
      ...(fingerprint ? { fingerprintSha256: fingerprint } : {}),
      ...(commonName ? { commonName } : { commonName: SANDBOX_CA_COMMON_NAME }),
      ...(certificate ? { notAfter: certificate.validTo } : {}),
      keychain,
      trusted,
      ...(message ? { message } : {}),
    };
  }

  async function generate(): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stamp = `${process.pid}-${Date.now()}`;
    const temporaryPem = join(directory, `${CERT_FILE}.${stamp}.tmp`);
    const temporaryKey = join(directory, `${KEY_FILE}.${stamp}.tmp`);
    await run(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-sha256",
        "-days",
        String(SANDBOX_CA_VALID_DAYS),
        "-subj",
        `/CN=${SANDBOX_CA_COMMON_NAME}/O=Orvlet`,
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-addext",
        "subjectKeyIdentifier=hash",
        "-keyout",
        temporaryKey,
        "-out",
        temporaryPem,
      ],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
    );
    // LibreSSL creates the key with the process umask; the key must be owner-only whatever the tool did.
    await chmod(temporaryKey, 0o600);
    await rename(temporaryPem, certificatePath);
    await rename(temporaryKey, keyPath);
    await writeFile(
      metaPath,
      JSON.stringify({ createdAt: Date.now(), commonName: SANDBOX_CA_COMMON_NAME } satisfies CaMeta),
      { mode: 0o600 },
    );
  }

  async function installTrust(): Promise<{ ok: boolean; message?: string }> {
    const result = await runSecurity(["add-trusted-cert", "-r", "trustRoot", "-k", keychain, certificatePath]);
    if (!result.ok) {
      return { ok: false, message: result.stderr.trim().slice(0, 300) || "The keychain refused the certificate." };
    }
    return { ok: true };
  }

  async function removeTrust(): Promise<{ ok: boolean; message?: string }> {
    if (!(await exists(certificatePath))) return { ok: true };
    // `remove-trusted-cert` has no keychain selector: it removes the user-domain trust setting
    // (the certificate and key files stay on disk).
    const result = await runSecurity(["remove-trusted-cert", certificatePath]);
    if (!result.ok && !/could not be found|not found|no such file/iu.test(result.stderr)) {
      return { ok: false, message: result.stderr.trim().slice(0, 300) || "The keychain refused the change." };
    }
    return { ok: true };
  }

  async function exists(path: string): Promise<boolean> {
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  }

  return {
    async getStatus(): Promise<SandboxCertificateAuthorityStatus> {
      return statusOf();
    },

    /** Creates the CA when needed and adds its public certificate to the user's keychain trust. */
    async install(): Promise<SandboxCertificateAuthorityChange> {
      if (!supported) {
        return { status: await statusOf(), changed: false, message: "Sandbox certificate trust is managed on macOS only." };
      }
      if (!(await exists(certificatePath)) || !(await exists(keyPath))) {
        try {
          await generate();
        } catch (error) {
          return {
            status: await statusOf("The sandbox certificate authority could not be created."),
            changed: false,
            message: error instanceof Error ? error.message.slice(0, 300) : "The CA could not be created.",
          };
        }
      }
      const installed = await installTrust();
      const status = await statusOf(installed.ok ? undefined : installed.message);
      if (status.trusted) return { status, changed: true };
      return { status, changed: false, ...(installed.message ? { message: installed.message } : {}) };
    },

    /** Replaces the key and certificate, then restores trust when it was installed. */
    async rotate(): Promise<SandboxCertificateAuthorityChange> {
      if (!supported) {
        return { status: await statusOf(), changed: false, message: "Sandbox certificate trust is managed on macOS only." };
      }
      const before = await statusOf();
      if (before.trusted) {
        const removed = await removeTrust();
        if (!removed.ok) {
          return { status: before, changed: false, message: removed.message };
        }
      }
      try {
        await rm(certificatePath, { force: true });
        await rm(keyPath, { force: true });
        await rm(metaPath, { force: true });
        await generate();
      } catch (error) {
        return {
          status: await statusOf("The sandbox certificate authority could not be rotated."),
          changed: false,
          message: error instanceof Error ? error.message.slice(0, 300) : "The CA could not be rotated.",
        };
      }
      if (before.trusted) {
        const installed = await installTrust();
        const status = await statusOf(installed.ok ? undefined : installed.message);
        return status.trusted
          ? { status, changed: true }
          : { status, changed: true, ...(installed.message ? { message: installed.message } : {}) };
      }
      return { status: await statusOf(), changed: true };
    },

    /** Removes operating-system trust; the certificate and key stay for a later install. */
    async remove(): Promise<SandboxCertificateAuthorityChange> {
      if (!supported) {
        return { status: await statusOf(), changed: false, message: "Sandbox certificate trust is managed on macOS only." };
      }
      const removed = await removeTrust();
      const status = await statusOf(removed.ok ? undefined : removed.message);
      return { status, changed: removed.ok, ...(removed.message ? { message: removed.message } : {}) };
    },

    /** Test seam: the stored CA metadata (no key material). */
    async readMeta(): Promise<CaMeta | null> {
      return readMeta();
    },
  };
}

export type SandboxCertificateAuthorityAccess = ReturnType<typeof createSandboxCertificateAuthorityAccess>;
