// Device registry of the headless server (specs/headless-server.md, "Authentication, roles and
// signed run grants"). This module is the only writer of `devices.json`, `signing.key` and
// `owner.token`; every write holds the registry lock. Only the SHA-256 of a device secret is stored.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensurePrivateDir, withFileLock, writeJsonFileAtomic } from "./file-io.js";
import { readJsonFile } from "./config-files.js";

export const SERVE_ROLES = ["view", "start", "admin"] as const;
export type ServeRole = (typeof SERVE_ROLES)[number];

const deviceSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u),
  name: z.string().min(1).max(64),
  role: z.enum(SERVE_ROLES),
  secretSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAt: z.string(),
  revokedAt: z.string().optional(),
});

const devicesFileSchema = z.strictObject({
  version: z.literal(1),
  devices: z.array(deviceSchema).max(256),
});

export type DeviceRecord = z.infer<typeof deviceSchema>;
type DevicesFile = z.infer<typeof devicesFileSchema>;

export const TOKEN_PREFIX = "orvs1";

export function roleAtLeast(role: ServeRole, needed: ServeRole): boolean {
  return SERVE_ROLES.indexOf(role) >= SERVE_ROLES.indexOf(needed);
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function parseToken(token: string): { deviceId: string; secret: string } | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const [, deviceId, secret] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]{16,64}$/u.test(deviceId) || !/^[A-Za-z0-9_-]{32,128}$/u.test(secret)) return null;
  return { deviceId, secret };
}

export function secretMatches(secret: string, expectedSha256: string): boolean {
  const actual = Buffer.from(hashSecret(secret), "hex");
  const expected = Buffer.from(expectedSha256, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A new device id, secret and token (the token is shown once and never stored). */
export function mintDeviceCredentials(): { deviceId: string; secret: string; token: string } {
  const deviceId = randomBytes(12).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  return { deviceId, secret, token: `${TOKEN_PREFIX}.${deviceId}.${secret}` };
}

export class DevicesStore {
  readonly devicesPath: string;
  readonly signingKeyPath: string;
  readonly ownerTokenPath: string;

  constructor(readonly stateDir: string) {
    this.devicesPath = join(stateDir, "devices.json");
    this.signingKeyPath = join(stateDir, "signing.key");
    this.ownerTokenPath = join(stateDir, "owner.token");
  }

  read(): Promise<DevicesFile> {
    return readJsonFile(this.devicesPath, devicesFileSchema, { version: 1, devices: [] });
  }

  private async update<T>(change: (file: DevicesFile) => T): Promise<T> {
    await ensurePrivateDir(this.stateDir);
    return withFileLock(this.devicesPath, async () => {
      const file = await this.read();
      const result = change(file);
      await writeJsonFileAtomic(this.devicesPath, file);
      return result;
    });
  }

  async add(name: string, role: ServeRole): Promise<{ device: DeviceRecord; token: string }> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 64) throw new Error("A device name has 1 to 64 characters.");
    const credentials = mintDeviceCredentials();
    const device: DeviceRecord = {
      id: credentials.deviceId,
      name: trimmed,
      role,
      secretSha256: hashSecret(credentials.secret),
      createdAt: new Date().toISOString(),
    };
    await this.update((file) => {
      if (file.devices.filter((entry) => !entry.revokedAt).length >= 128)
        throw new Error("At most 128 devices can be paired.");
      file.devices.push(device);
    });
    return { device, token: credentials.token };
  }

  async revoke(idOrName: string): Promise<DeviceRecord> {
    return this.update((file) => {
      const device = file.devices.find(
        (entry) => !entry.revokedAt && (entry.id === idOrName || entry.name === idOrName),
      );
      if (!device) throw new Error(`No paired device ${idOrName}.`);
      device.revokedAt = new Date().toISOString();
      return device;
    });
  }

  /** The owner (admin) device's token, created on the first start and kept in `owner.token`. */
  async ensureOwnerToken(): Promise<string> {
    await ensurePrivateDir(this.stateDir);
    const existing = await readFile(this.ownerTokenPath, "utf8").then(
      (text) => text.trim(),
      () => "",
    );
    const parsed = existing ? parseToken(existing) : null;
    if (parsed) {
      const file = await this.read();
      const device = file.devices.find((entry) => entry.id === parsed.deviceId && !entry.revokedAt);
      if (device && device.role === "admin" && secretMatches(parsed.secret, device.secretSha256)) return existing;
    }
    const { token } = await this.add("Owner", "admin");
    await writeFile(this.ownerTokenPath, `${token}\n`, { mode: 0o600 });
    await chmod(this.ownerTokenPath, 0o600);
    return token;
  }

  /** The HMAC key for run grants; created on first use. */
  async signingKey(): Promise<Buffer> {
    await ensurePrivateDir(this.stateDir);
    return withFileLock(this.signingKeyPath, async () => {
      const existing = await readFile(this.signingKeyPath).catch(() => undefined);
      if (existing && existing.length === 32) return existing;
      const key = randomBytes(32);
      await writeFile(this.signingKeyPath, key, { mode: 0o600 });
      await chmod(this.signingKeyPath, 0o600);
      return key;
    });
  }

  /** Replaces the signing key: every grant issued before becomes invalid. */
  async rotateSigningKey(): Promise<void> {
    await ensurePrivateDir(this.stateDir);
    await withFileLock(this.signingKeyPath, async () => {
      await writeFile(this.signingKeyPath, randomBytes(32), { mode: 0o600 });
      await chmod(this.signingKeyPath, 0o600);
    });
  }
}
