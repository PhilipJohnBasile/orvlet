// Authentication, roles and signed run grants of `orvlet serve` (specs/headless-server.md). Paired
// devices come from `devices.json` (re-read when it changes); sidecars and routines get in-memory
// devices that exist only while the server runs. A grant binds one run to one device with an
// HMAC-SHA256 signature under `signing.key`.
import { createHmac, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  DevicesStore,
  hashSecret,
  mintDeviceCredentials,
  parseToken,
  roleAtLeast,
  secretMatches,
  type DeviceRecord,
  type ServeRole,
} from "./devices-store.js";
import { ServeApiError } from "./errors.js";

export interface Principal {
  deviceId: string;
  name: string;
  role: ServeRole;
}

const LOCKOUT_FAILURES = 10;
const LOCKOUT_WINDOW_MS = 60_000;
const MAX_FAILURE_SOURCES = 10_000;
const SWEEP_INTERVAL_MS = 1_000;

interface GrantPayload {
  v: 1;
  runId: string;
  deviceId: string;
  issuedAt: number;
}

export class ServeAuthenticator {
  private devices: DeviceRecord[] = [];
  private devicesStamp = "";
  private key: Buffer | undefined;
  private keyStamp = "";
  private readonly ephemeral = new Map<string, { name: string; role: ServeRole; secretSha256: string }>();
  private readonly failures = new Map<string, { count: number; since: number; lockedUntil: number }>();
  private lastSweep = 0;

  constructor(private readonly store: DevicesStore) {}

  /**
   * A valid token always authenticates. Failures are counted per source; after ten in a minute,
   * further failures from that source get 429. The table is bounded (the oldest source is dropped)
   * and swept at most once a second, so a flood of bad tokens cannot block the event loop.
   */
  async authenticate(token: string | undefined, peer: string): Promise<Principal> {
    const principal = token ? await this.lookup(token) : null;
    if (principal) return principal;
    const now = Date.now();
    this.sweep(now);
    const record = this.failures.get(peer);
    if (record && record.lockedUntil > now)
      throw new ServeApiError("locked_out", "Too many failed attempts. Try again in a minute.");
    const current = record && now - record.since < LOCKOUT_WINDOW_MS ? record : { count: 0, since: now, lockedUntil: 0 };
    current.count += 1;
    if (current.count >= LOCKOUT_FAILURES) current.lockedUntil = now + LOCKOUT_WINDOW_MS;
    // Re-inserting keeps the map in last-failure order, so the oldest source is first.
    this.failures.delete(peer);
    this.failures.set(peer, current);
    while (this.failures.size > MAX_FAILURE_SOURCES) {
      const oldest = this.failures.keys().next().value;
      if (oldest === undefined) break;
      this.failures.delete(oldest);
    }
    throw new ServeApiError("unauthenticated", token ? "The token is not valid." : "A bearer token is required.");
  }

  /** Drops expired sources, at most once a second. */
  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const [key, value] of this.failures)
      if (now - value.since > LOCKOUT_WINDOW_MS && value.lockedUntil < now) this.failures.delete(key);
  }

  private async lookup(token: string): Promise<Principal | null> {
    const parsed = parseToken(token);
    if (!parsed) return null;
    const temporary = this.ephemeral.get(parsed.deviceId);
    if (temporary) {
      return secretMatches(parsed.secret, temporary.secretSha256)
        ? { deviceId: parsed.deviceId, name: temporary.name, role: temporary.role }
        : null;
    }
    const device = (await this.currentDevices()).find((entry) => entry.id === parsed.deviceId);
    if (!device || device.revokedAt || !secretMatches(parsed.secret, device.secretSha256)) return null;
    return { deviceId: device.id, name: device.name, role: device.role };
  }

  /** Whether the device still exists and is not revoked (grants of revoked devices are void). */
  async deviceActive(deviceId: string): Promise<boolean> {
    if (this.ephemeral.has(deviceId)) return true;
    const device = (await this.currentDevices()).find((entry) => entry.id === deviceId);
    return Boolean(device && !device.revokedAt);
  }

  private async currentDevices(): Promise<DeviceRecord[]> {
    const info = await stat(this.store.devicesPath).catch(() => undefined);
    const stamp = info ? `${info.mtimeMs}:${info.size}:${info.ino}` : "missing";
    if (stamp !== this.devicesStamp) {
      this.devices = (await this.store.read()).devices;
      this.devicesStamp = stamp;
    }
    return this.devices;
  }

  /** An in-memory device for a sidecar or a routine; its token is valid until removed. */
  addEphemeralDevice(name: string, role: ServeRole): { deviceId: string; token: string } {
    if (role === "admin") throw new Error("In-memory devices cannot be administrators.");
    const credentials = mintDeviceCredentials();
    this.ephemeral.set(credentials.deviceId, { name, role, secretSha256: hashSecret(credentials.secret) });
    return { deviceId: credentials.deviceId, token: credentials.token };
  }

  removeEphemeralDevice(deviceId: string): void {
    this.ephemeral.delete(deviceId);
  }

  requireRole(principal: Principal, needed: ServeRole): void {
    if (!roleAtLeast(principal.role, needed))
      throw new ServeApiError("forbidden", `This needs the ${needed} role; the device has ${principal.role}.`);
  }

  private async signingKey(): Promise<Buffer> {
    const info = await stat(this.store.signingKeyPath).catch(() => undefined);
    const stamp = info ? `${info.mtimeMs}:${info.size}:${info.ino}` : "missing";
    if (!this.key || stamp !== this.keyStamp) {
      this.key = await this.store.signingKey();
      const after = await stat(this.store.signingKeyPath);
      this.keyStamp = `${after.mtimeMs}:${after.size}:${after.ino}`;
    }
    return this.key;
  }

  async issueGrant(runId: string, deviceId: string): Promise<string> {
    const payload: GrantPayload = { v: 1, runId, deviceId, issuedAt: Date.now() };
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signature = createHmac("sha256", await this.signingKey()).update(encoded).digest("base64url");
    return `${encoded}.${signature}`;
  }

  /** Throws unless `grant` is a valid signature for this run and this (still active) device. */
  async verifyGrant(grant: string | undefined, runId: string, principal: Principal): Promise<void> {
    const refuse = (message: string) => new ServeApiError("forbidden", message);
    if (!grant) throw refuse("This run needs its grant (X-Orvlet-Run-Grant).");
    const [encoded, signature, extra] = grant.split(".");
    if (!encoded || !signature || extra !== undefined) throw refuse("The run grant is malformed.");
    const expected = createHmac("sha256", await this.signingKey()).update(encoded).digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw refuse("The run grant signature is not valid.");
    let payload: GrantPayload;
    try {
      payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as GrantPayload;
    } catch {
      throw refuse("The run grant is malformed.");
    }
    if (payload.v !== 1 || payload.runId !== runId) throw refuse("The grant is for another run.");
    if (payload.deviceId !== principal.deviceId) throw refuse("The grant belongs to another device.");
    if (!(await this.deviceActive(payload.deviceId))) throw refuse("The device of this grant was revoked.");
  }
}
