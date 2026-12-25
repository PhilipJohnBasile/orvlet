// specs/orvlet-engine-lan-sharing.md, "Network peer and second-device check (ledger row 534)".
// Shared by the network-peer test and the second-device check: Main's own LAN sharing code
// (settings file, sealed key, address check, control parameters) drives a real engine binary through Main's supervisor, the engine loads a
// real local model (never downloaded), and sharing is turned on for one non-loopback address of
// this Mac with Bonjour off. The key is a fresh random one sealed by a test-only cipher in a
// temporary folder that is removed on close.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  orvletEngineLanBaseUrl,
  orvletEngineLanViewSchema,
  type OrvletEngineLanClient,
  type OrvletEngineLanStatus,
} from "../../packages/shared/src/orvlet-engine-lan.ts";
import { buildOrvletEngineOptions, createOrvletEngineSupervisor } from "../../packages/desktop/src/main/orvletEngine.ts";
import { createOrvletEngineLanSharing } from "../../packages/desktop/src/main/orvletEngineLanSharing.ts";
import { parseLanRequestEntries, type LanRequestEntry } from "./orvlet-engine-lan-second-device-assess.ts";

const logger = { info: () => {}, warn: () => {} };

/** Test-only sealing: reversible, never used for a real key (the product uses Electron safeStorage). */
const testEncryption = {
  encrypt: async (plaintext: string) => `test-sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.replace(/^test-sealed:/, ""), "base64").toString("utf8"),
};

export interface LanShareSession {
  readonly baseUrl: string;
  readonly key: string;
  readonly loadedModel: string;
  readonly status: OrvletEngineLanStatus;
  /** Every IPv4 address of this Mac, so a caller can tell a request from another host. */
  readonly ownAddresses: ReadonlySet<string>;
  clients(): Promise<OrvletEngineLanClient[]>;
  /**
   * The `lan.request` entries of this run's engine log (`{stateDirectory}/logs/engine.log` and its
   * rotations): client address, method, route and status of each served request. Empty after close.
   */
  requestLog(): Promise<LanRequestEntry[]>;
  /** Stops sharing, stops the engine and removes the temporary folder. Safe to call twice. */
  close(): Promise<{ stoppedEnabled: boolean }>;
}

export function ownIPv4Addresses(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flatMap((entries) => entries ?? [])
      .filter((entry) => entry.family === "IPv4")
      .map((entry) => entry.address),
  );
}

export async function startLanShareSession(options: {
  engineBinary: string;
  modelHome: string;
  lanAddress: string;
  model: string;
  port?: number;
}): Promise<LanShareSession> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lan-peer-"));
  const engineOptions = { ...buildOrvletEngineOptions({}, join(root, "data"), options.modelHome), idleUnloadSeconds: 900 };
  // buildOrvletEngineOptions sets stateDirectory to {dataRoot}/engine; the engine log lives in its logs/.
  const logFolder = join(engineOptions.stateDirectory ?? join(root, "data", "engine"), "logs");
  const supervisor = createOrvletEngineSupervisor({
    executablePath: options.engineBinary,
    env: {},
    logger,
    engineOptions: () => engineOptions,
    startTimeoutMs: 60_000,
  });
  const sharing = createOrvletEngineLanSharing({
    engine: supervisor,
    filePath: join(root, "engine-lan-sharing.json"),
    encryption: testEncryption,
    networkInterfaces: () => networkInterfaces(),
    hostName: () => hostname(),
    logger,
  });
  let closed: Promise<{ stoppedEnabled: boolean }> | undefined;
  const close = () =>
    (closed ??= (async () => {
      const stopped = await sharing.stop().catch(() => undefined);
      await supervisor.dispose().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
      return { stoppedEnabled: stopped?.status.enabled ?? false };
    })());

  try {
    const before = await sharing.view();
    if (!before.interfaces.some((entry) => entry.address === options.lanAddress)) {
      throw new Error(
        `${options.lanAddress} is not one of this Mac's LAN or Tailscale addresses (${before.interfaces.map((entry) => entry.address).join(", ")}).`,
      );
    }
    await supervisor.load(options.model);
    const loadedModel = supervisor.state().status?.model?.id;
    if (!loadedModel) throw new Error("The engine did not report a loaded model.");
    const started = orvletEngineLanViewSchema.parse(
      await sharing.start({
        address: options.lanAddress,
        port: options.port ?? 47_832,
        advertise: false,
        advertiseOpenAI: false,
      }),
    );
    const baseUrl = orvletEngineLanBaseUrl(started.status);
    if (!baseUrl) throw new Error("Sharing did not start.");
    const key = await sharing.revealKey();
    return {
      baseUrl,
      key,
      loadedModel,
      status: started.status,
      ownAddresses: ownIPv4Addresses(),
      clients: async () => orvletEngineLanViewSchema.parse(await sharing.view()).status.clients,
      requestLog: async () => {
        // Oldest rotation first, so entries keep their order.
        const texts = await Promise.all(
          ["engine.log.2", "engine.log.1", "engine.log"].map((name) => readFile(join(logFolder, name), "utf8").catch(() => "")),
        );
        return parseLanRequestEntries(texts.join("\n"));
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
