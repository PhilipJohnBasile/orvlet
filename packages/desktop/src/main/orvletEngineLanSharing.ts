// Opt-in LAN model sharing for the Orvlet Engine (specs/orvlet-engine-lan-sharing.md). Main owns the
// settings file, the LAN key (sealed with the OS-backed credential encryption) and the address
// check; the engine owns the listener, the limits, the client list and Bonjour. Sharing lasts until
// the user stops it, the engine stops or Orvlet quits: nothing here turns it back on by itself.
import { execFile } from "node:child_process";
import { X509Certificate, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isIP } from "node:net";
import {
  ORVLET_ENGINE_LAN_OFF,
  orvletEngineLanCertificatePemSchema,
  orvletEngineLanKeySchema,
  orvletEngineLanStartRequestSchema,
  orvletEngineLanStatusSchema,
  type OrvletEngineLanCertificateInfo,
  type OrvletEngineLanInterface,
  type OrvletEngineLanSettings,
  type OrvletEngineLanStatus,
  type OrvletEngineLanView,
} from "@orvlet/shared/orvlet-engine-lan";
import {
  namedKeyViews,
  namedKeysForStart as openNamedKeys,
  sealNamedKey,
  withoutNamedKey,
} from "./engineLanNamedKeys.row2369.js";
import {
  readLanSharingFile,
  writeLanSharingFile,
  type LanSharingFile,
} from "./engineLanSharingFile.js";
import { createLanPasskeyGatewaySync, createLanPasskeyGate, type LanPasskeyMethods } from "./passkeyLanGate.row1515.js";
import type { PasskeySharedAccess } from "./passkeySharedAccess.row1515.js";
import { classifyRemoteAddress } from "./remoteControl/remoteControlNetwork.js";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";

export interface LanSharingEncryption {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export type LanSharingMethod = "lanSharingStart" | "lanSharingStop" | "lanSharingStatus" | "lanSharingPasskeySessions";

/** The part of the engine supervisor LAN sharing uses. */
export interface LanSharingEngine {
  /** `lanSharingStart` starts the engine when needed; the others answer undefined when it is not running. */
  lanSharing(method: LanSharingMethod, params?: Record<string, unknown>): Promise<unknown>;
}

interface NetworkInterfaceInfoLike {
  address: string;
  family: string | number;
  internal: boolean;
}

export interface OrvletEngineLanSharing {
  view(): Promise<OrvletEngineLanView>;
  start(request: unknown): Promise<OrvletEngineLanView>;
  stop(): Promise<OrvletEngineLanView>;
  regenerateKey(): Promise<OrvletEngineLanView>;
  /** A further named key (row 2369); its text is in `key`, once, and never stored. */
  addNamedKey(request: unknown): Promise<{ view: OrvletEngineLanView; key: string }>;
  /** Revokes one named key on its own; a running share switches at once and only that key stops working. */
  revokeNamedKey(name: unknown): Promise<OrvletEngineLanView>;
  /** The key for Copy key; generated (and stored) when there is none yet. While passkey gating is on, a valid passkey session token is required. */
  revealKey(passkeySessionToken?: string): Promise<string>;
  /** A new certificate; a running HTTPS share restarts with it. */
  regenerateCertificate(): Promise<OrvletEngineLanView>;
  /** The certificate (PEM, public) for Export certificate. */
  certificatePem(): Promise<string>;
}

/** The full LAN sharing surface: sharing plus passkey gating (row 1515), never tokens in views. */
export type OrvletEngineLanSharingService = OrvletEngineLanSharing & LanPasskeyMethods;

/** Makes the share's self-signed identity: a `.p12` (key and certificate) and the certificate's PEM. */
export interface LanCertificateMaker {
  make(options: { commonName: string; names: readonly string[]; passphrase: string; p12Path: string; pemPath: string }): Promise<void>;
}

/** A new LAN key: `orvlet-lan-` and 256 random bits. */
export function generateLanKey(): string {
  return `orvlet-lan-${randomBytes(32).toString("hex")}`;
}

/** This Mac's IPv4 addresses that sharing may bind: local network first, then Tailscale. */
export function listLanSharingInterfaces(
  interfaces: Record<string, NetworkInterfaceInfoLike[] | undefined>,
): OrvletEngineLanInterface[] {
  const options: OrvletEngineLanInterface[] = [];
  const seen = new Set<string>();
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      const address = entry.address.trim();
      if (isIP(address) !== 4 || seen.has(address)) continue;
      const kind = classifyRemoteAddress(address);
      if (kind !== "lan" && kind !== "tailscale") continue;
      seen.add(address);
      options.push({ address, interfaceName: interfaceName.slice(0, 64), kind });
    }
  }
  return options.sort((a, b) => Number(a.kind === "tailscale") - Number(b.kind === "tailscale") || a.address.localeCompare(b.address));
}

const CERTIFICATE_DAYS = 397;
const RENEW_BEFORE_MS = 30 * 86_400_000;

function run(executable: string, args: readonly string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { cwd, timeout: 30_000, env: { PATH: "/usr/bin:/bin" } }, (error) => {
      if (error) reject(new Error("The HTTPS certificate could not be made with /usr/bin/openssl."));
      else resolve();
    });
  });
}

/** A DNS label from this Mac's name (letters, digits and hyphens), for `<name>.local`. */
export function localHostLabel(hostName: string): string | null {
  const label = hostName
    .replace(/\.local\.?$/iu, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63);
  return label || null;
}

/**
 * The certificate maker: macOS's `/usr/bin/openssl` (LibreSSL), arguments only, no shell, no
 * network. A P-256 key, a certificate valid 397 days for `names`, and a PKCS#12 macOS reads (3DES,
 * SHA-1 MAC). The work folder is private (0700) and removed at once; the passphrase is a file there.
 */
export function createOpensslCertificateMaker(openssl = "/usr/bin/openssl"): LanCertificateMaker {
  return {
    async make({ commonName, names, passphrase, p12Path, pemPath }) {
      const folder = await mkdtemp(join(tmpdir(), "orvlet-lan-tls-"));
      try {
        await chmod(folder, 0o700);
        await writeFile(join(folder, "pass"), `${passphrase}\n`, { mode: 0o600 });
        const alternativeNames = names.map((name) => (isIP(name) ? `IP:${name}` : `DNS:${name}`)).join(",");
        await run(openssl, ["ecparam", "-name", "prime256v1", "-param_enc", "named_curve", "-genkey", "-noout", "-out", "ec.pem"], folder);
        await run(openssl, ["pkcs8", "-topk8", "-nocrypt", "-in", "ec.pem", "-out", "key.pem"], folder);
        await run(openssl, ["req", "-new", "-x509", "-key", "key.pem", "-out", "cert.pem", "-days", String(CERTIFICATE_DAYS), "-sha256", "-utf8",
          "-subj", `/CN=${commonName}`, "-addext", `subjectAltName=${alternativeNames}`, "-addext", "extendedKeyUsage=serverAuth",
          "-addext", "basicConstraints=critical,CA:FALSE"], folder);
        await run(openssl, ["pkcs12", "-export", "-inkey", "key.pem", "-in", "cert.pem", "-out", "share.p12", "-passout", "file:pass",
          "-certpbe", "PBE-SHA1-3DES", "-keypbe", "PBE-SHA1-3DES", "-macalg", "sha1", "-name", commonName], folder);
        for (const [source, target] of [["share.p12", p12Path], ["cert.pem", pemPath]] as const) {
          const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
          try {
            await writeFile(temporary, await readFile(join(folder, source)), { mode: 0o600 });
            await rename(temporary, target);
          } finally {
            await rm(temporary, { force: true });
          }
        }
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  };
}

/** The public facts of a PEM certificate: SHA-256 fingerprint, names and dates. */
export function describeCertificate(pem: string): { fingerprint: string; addresses: string[]; createdAt: number; expiresAt: number } {
  const certificate = new X509Certificate(pem);
  const addresses = (certificate.subjectAltName ?? "")
    .split(",")
    .map((entry) => entry.trim().replace(/^(IP Address|DNS):/u, ""))
    .filter(Boolean);
  return {
    fingerprint: certificate.fingerprint256,
    addresses,
    createdAt: Date.parse(certificate.validFrom),
    expiresAt: Date.parse(certificate.validTo),
  };
}

/** The Bonjour name devices see: "Orvlet on <this Mac>", at most 63 bytes. */
export function lanServiceName(hostName: string): string {
  const base = [...hostName.replace(/\.local\.?$/iu, "")]
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join("")
    .trim();
  let name = base ? `Orvlet on ${base}` : "Orvlet Engine";
  while (Buffer.byteLength(name, "utf8") > 63) name = name.slice(0, -1);
  return name;
}

export function createOrvletEngineLanSharing(options: {
  engine: LanSharingEngine;
  filePath: string;
  encryption: LanSharingEncryption;
  networkInterfaces: () => Record<string, NetworkInterfaceInfoLike[] | undefined>;
  hostName: () => string;
  logger: { info(message: string): void; warn(message: string): void };
  /** Defaults to `/usr/bin/openssl`. */
  certificateMaker?: LanCertificateMaker;
  /** Passkey gating for this share (row 1515); absent in tests that do not configure it. */
  passkey?: PasskeySharedAccess;
  now?: () => number;
}): OrvletEngineLanSharingService {
  const certificateMaker = options.certificateMaker ?? createOpensslCertificateMaker();
  const now = options.now ?? Date.now;
  const p12Path = join(dirname(options.filePath), "engine-lan-tls.p12");
  const pemPath = join(dirname(options.filePath), "engine-lan-tls.pem");
  let queue: Promise<unknown> = Promise.resolve();
  /** One change at a time: reads and writes of the file never interleave. */
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const read = () => readLanSharingFile(options.filePath);
  const write = (file: LanSharingFile) => writeLanSharingFile(options.filePath, file);

  /** The stored key, or a new one sealed and stored first. Fails closed without OS encryption. */
  const ensureKey = async (file: LanSharingFile, regenerate = false): Promise<{ key: string; file: LanSharingFile }> => {
    if (file.sealedKey && !regenerate) {
      const key = await options.encryption.decrypt(file.sealedKey);
      if (orvletEngineLanKeySchema.safeParse(key).success) return { key, file };
    }
    const key = generateLanKey();
    const sealedKey = await options.encryption.encrypt(key);
    // Read back before relying on it, so a key that cannot be recovered is never handed out.
    if ((await options.encryption.decrypt(sealedKey)) !== key) throw new Error("OS credential storage is unavailable.");
    const next = { ...file, sealedKey };
    await write(next);
    return { key, file: next };
  };

  /**
   * The share's certificate and passphrase: the stored one, or a new one when there is none, when
   * it does not name `address`, when it expires within 30 days or when asked. Fails closed without
   * OS encryption, and when the stored file is missing or readable by others.
   */
  const ensureCertificate = async (
    file: LanSharingFile,
    address: string | null,
    regenerate = false,
  ): Promise<{ file: LanSharingFile; passphrase: string }> => {
    const record = file.certificate ?? null;
    if (record && !regenerate) {
      const usable =
        (address === null || record.addresses.includes(address)) &&
        record.expiresAt - now() > RENEW_BEFORE_MS &&
        (await stat(p12Path).then((info) => info.isFile() && (info.mode & 0o077) === 0, () => false));
      if (usable) return { file, passphrase: await options.encryption.decrypt(record.sealedPassphrase) };
    }
    const passphrase = randomBytes(32).toString("hex");
    const sealedPassphrase = await options.encryption.encrypt(passphrase);
    if ((await options.encryption.decrypt(sealedPassphrase)) !== passphrase) throw new Error("OS credential storage is unavailable.");
    const host = localHostLabel(options.hostName());
    // Tailscale addresses are named only when the share itself is on Tailscale.
    const interfaces = listLanSharingInterfaces(options.networkInterfaces());
    const onTailscale = interfaces.some((option) => option.address === address && option.kind === "tailscale");
    const names = [
      ...new Set([
        ...(address ? [address] : []),
        ...interfaces.filter((option) => option.kind === "lan" || onTailscale).map((option) => option.address),
        ...(host ? [`${host}.local`] : []),
        "localhost",
      ]),
    ];
    await mkdir(dirname(p12Path), { recursive: true, mode: 0o700 });
    // Temporary copies an interrupted write left behind go first.
    for (const name of await readdir(dirname(p12Path)).catch(() => [] as string[])) {
      if (/^engine-lan-tls\.(p12|pem)\..*\.tmp$/u.test(name)) await rm(join(dirname(p12Path), name), { force: true });
    }
    await certificateMaker.make({
      commonName: lanServiceName(options.hostName()).replace(/[/=]/gu, "-"),
      names,
      passphrase,
      p12Path,
      pemPath,
    });
    const facts = describeCertificate(await readFile(pemPath, "utf8"));
    const next: LanSharingFile = { ...file, certificate: { sealedPassphrase, ...facts } };
    await write(next);
    options.logger.info(`[orvlet-engine] made a new HTTPS certificate for sharing (${facts.fingerprint})`);
    return { file: next, passphrase };
  };

  const certificateInfo = (file: LanSharingFile): OrvletEngineLanCertificateInfo | null =>
    file.certificate
      ? {
          fingerprint: file.certificate.fingerprint,
          addresses: file.certificate.addresses,
          createdAt: file.certificate.createdAt,
          expiresAt: file.certificate.expiresAt,
        }
      : null;

  const status = async (method: LanSharingMethod, params?: Record<string, unknown>): Promise<OrvletEngineLanStatus> => {
    const result = await options.engine.lanSharing(method, params);
    if (result === undefined) return ORVLET_ENGINE_LAN_OFF;
    const parsed = orvletEngineLanStatusSchema.safeParse(result);
    if (!parsed.success) throw new Error("The Orvlet Engine returned a sharing status Orvlet cannot read.");
    return parsed.data;
  };

  const passkeyGate = createLanPasskeyGate(options.passkey);
  const passkeySync = createLanPasskeyGatewaySync(passkeyGate, (lanPasskey) => options.engine.lanSharing("lanSharingPasskeySessions", { lanPasskey }), (message) => options.logger.warn(message));
  const namedKeysForStart = (file: LanSharingFile) => openNamedKeys(file.namedKeys ?? [], options.encryption);
  const view = (file: LanSharingFile, engineStatus: OrvletEngineLanStatus): OrvletEngineLanView => ({
    settings: file.settings,
    hasKey: file.sealedKey !== null,
    namedKeys: namedKeyViews(file.namedKeys ?? []),
    interfaces: listLanSharingInterfaces(options.networkInterfaces()),
    status: engineStatus,
    certificate: certificateInfo(file),
    ...(passkeyGate.summary() ? { passkey: passkeyGate.summary() } : {}),
  });

  /** Starts (or restarts) the share; with HTTPS on, with a certificate that names its address. */
  const startWith = async (file: LanSharingFile, key: string): Promise<{ file: LanSharingFile; status: OrvletEngineLanStatus }> => {
    const settings = file.settings;
    if (!settings.address) throw new Error("Choose the network address to share on.");
    let current = file;
    let tls: { p12Path: string; passphrase: string } | undefined;
    if (settings.https === true) {
      const ensured = await ensureCertificate(file, settings.address);
      current = ensured.file;
      tls = { p12Path, passphrase: ensured.passphrase };
    }
    const passkey = await passkeyGate.gatewaySync();
    const extraKeys = await namedKeysForStart(current);
    const started = await status("lanSharingStart", {
      lan: {
        address: settings.address,
        port: settings.port,
        key,
        advertise: settings.advertise,
        advertiseOpenAI: settings.advertiseOpenAI,
        serviceName: lanServiceName(options.hostName()),
        ...(extraKeys.length > 0 ? { extraKeys } : {}),
        ...(tls ? { tls } : {}),
        ...(passkey ? { passkey } : {}),
      },
    });
    if (passkey) passkeySync.noteStarted(passkey);
    return { file: current, status: started };
  };

  return {
    view: () =>
      serialized(async () => {
        await passkeyGate.ensureLoaded();
        const engineStatus = await status("lanSharingStatus");
        // Converge a running gateway whose session set drifted (a missed push, an engine restart).
        if (engineStatus.enabled) await passkeySync.push(); return view(await read(), engineStatus);
      }),
    passkeyStatus: passkeyGate.passkeyStatus,
    setPasskeyEnabled: passkeySync.wrap(passkeyGate.setPasskeyEnabled),
    beginPasskeyRegistration: passkeyGate.beginPasskeyRegistration,
    finishPasskeyRegistration: passkeyGate.finishPasskeyRegistration,
    beginPasskeyAuthentication: passkeyGate.beginPasskeyAuthentication,
    finishPasskeyAuthentication: passkeySync.wrap(passkeyGate.finishPasskeyAuthentication),
    revokePasskeyCredential: passkeySync.wrap(passkeyGate.revokePasskeyCredential),
    revokePasskeySession: passkeySync.wrap(passkeyGate.revokePasskeySession),
    generatePasskeyRecoveryCode: passkeyGate.generatePasskeyRecoveryCode,
    redeemPasskeyRecoveryCode: passkeySync.wrap(passkeyGate.redeemPasskeyRecoveryCode),
    start: (request) =>
      currentOfflineModeState()?.isOffline() === true
        ? Promise.reject(new Error(OFFLINE_ERROR_MESSAGE))
        :
      serialized(async () => {
        const parsed = orvletEngineLanStartRequestSchema.safeParse(request);
        if (!parsed.success) throw new Error("Choose an address and a port from 1024 to 65535.");
        await passkeyGate.requireSession(parsed.data.passkeySessionToken);
        const { address, port, advertise, advertiseOpenAI, https } = parsed.data;
        const kind = classifyRemoteAddress(address);
        if (kind !== "lan" && kind !== "tailscale") {
          throw new Error("Choose one of this Mac's local network or Tailscale addresses. Sharing never listens on every address.");
        }
        if (!listLanSharingInterfaces(options.networkInterfaces()).some((option) => option.address === address)) {
          throw new Error("The selected address is no longer available on this Mac.");
        }
        const settings: OrvletEngineLanSettings = { address, port, advertise, advertiseOpenAI, https: https === true };
        let file: LanSharingFile = { ...(await read()), settings };
        await write(file);
        const ensured = await ensureKey(file);
        file = ensured.file;
        const started = await startWith(file, ensured.key);
        options.logger.info(
          `[orvlet-engine] sharing on the local network at ${started.status.scheme ?? "http"}://${started.status.address ?? address}:${started.status.port ?? port}`,
        );
        return view(started.file, started.status);
      }),
    stop: () =>
      serialized(async () => {
        const stopped = await status("lanSharingStop");
        options.logger.info("[orvlet-engine] stopped sharing on the local network");
        return view(await read(), stopped);
      }),
    regenerateKey: () =>
      serialized(async () => {
        const ensured = await ensureKey(await read(), true);
        const running = await status("lanSharingStatus");
        // A running share switches to the new key at once; the old key stops working.
        const next = running.enabled ? await startWith(ensured.file, ensured.key) : { file: ensured.file, status: running };
        options.logger.info("[orvlet-engine] the LAN key was regenerated");
        return view(next.file, next.status);
      }),
    revealKey: (passkeySessionToken) =>
      serialized(async () => {
        await passkeyGate.requireSession(passkeySessionToken);
        return (await ensureKey(await read())).key;
      }),
    addNamedKey: (request) =>
      serialized(async () => {
        const file = await read();
        const sealed = await sealNamedKey(file.namedKeys ?? [], request, options.encryption, generateLanKey);
        const next: LanSharingFile = { ...file, namedKeys: [...(file.namedKeys ?? []), sealed.record] };
        await write(next);
        const running = await status("lanSharingStatus");
        // A running share takes the new key at once; the others keep working.
        const applied = running.enabled
          ? await startWith(next, (await ensureKey(next)).key)
          : { file: next, status: running };
        options.logger.info(`[orvlet-engine] added the LAN key '${sealed.record.name}'`);
        return { view: view(applied.file, applied.status), key: sealed.key };
      }),
    revokeNamedKey: (name) =>
      serialized(async () => {
        const file = await read();
        const remaining = withoutNamedKey(file.namedKeys ?? [], name);
        const next: LanSharingFile = { ...file, namedKeys: remaining };
        await write(next);
        const running = await status("lanSharingStatus");
        // The revoked key stops working at once; the primary key and the other named keys stay.
        const applied = running.enabled
          ? await startWith(next, (await ensureKey(next)).key)
          : { file: next, status: running };
        options.logger.info("[orvlet-engine] a named LAN key was revoked");
        return view(applied.file, applied.status);
      }),
    regenerateCertificate: () =>
      serialized(async () => {
        const file = await read();
        const ensured = await ensureCertificate(file, file.settings.address, true);
        const running = await status("lanSharingStatus");
        if (running.enabled && running.scheme === "https") {
          // A running HTTPS share switches to the new certificate at once.
          const key = await ensureKey(ensured.file);
          const next = await startWith(key.file, key.key);
          return view(next.file, next.status);
        }
        return view(ensured.file, running);
      }),
    certificatePem: () =>
      serialized(async () => {
        if (!(await read()).certificate) throw new Error("No HTTPS certificate yet. Turn on HTTPS or make one first.");
        const parsed = orvletEngineLanCertificatePemSchema.safeParse(await readFile(pemPath, "utf8"));
        if (!parsed.success) throw new Error("The HTTPS certificate cannot be read. Regenerate it.");
        return parsed.data;
      }),
  };
}
