// Per-user phone service composition. The Local Host and its stdio runtime own every task.
import { permissionMessages } from "@orvlet/shared/remote-control-policy/englishMessages";
import { networkInterfaces } from "node:os";
import { parseLocalHostServiceArgs } from "./service-options.js";
import { join } from "node:path";
import { createHeadlessLocalHostAgent } from "./local-host-agent.js";
import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";
import { RemoteControlController } from "@orvlet/services/remote-control/remoteControlController";
import { RemoteControlStore } from "@orvlet/services/remote-control/remoteControlStore";
import { listRemoteControlInterfaces } from "@orvlet/services/remote-control/remoteControlNetwork";
import { createRemoteControlLocalHost } from "@orvlet/client/conversation/remoteControlLocalHost";
import { createKeychainCredentialCipher, isKeychainCredentialValue, resolveServiceKeychainBackend, resolveCredentialKeyBackend, type OrvletCredentialCipher, LINUX_SECRET_SERVICE_UNAVAILABLE_MESSAGE } from "@orvlet/adapters/auth";
import { resolveNodeProviderRuntimePaths } from "@orvlet/provider-node";
import type { ServiceCommandContext } from "./service-contract.js";

/** Control credentials require native storage; Linux provider credentials retain the existing CLI key. */
export function createLocalHostServiceEncryption(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  const backend = resolveServiceKeychainBackend(env, platform);
  if (!backend) throw new Error("OS credential storage is unavailable. Unlock or configure your native keyring before starting the service.");
  const protect = (cipher: OrvletCredentialCipher) => ({
    encrypt: async (value: string) => cipher.encrypt(value),
    decrypt: async (value: string) => {
      if (!isKeychainCredentialValue(value)) throw new Error("The existing credential format cannot be opened by this host. It was preserved.");
      return cipher.decrypt(value);
    },
  });
  const phone = protect(createKeychainCredentialCipher({ backend, env }));
  return {
    phone,
    provider: platform === "linux"
      ? protect(createKeychainCredentialCipher({ backend: resolveCredentialKeyBackend(env, platform), env }))
      : phone,
  };
}

export async function runLocalHostService(context: ServiceCommandContext, platform: NodeJS.Platform = process.platform): Promise<number> {
  const options = parseLocalHostServiceArgs(context.argv, context.cwd());
  Object.assign(process.env, context.env);
  const paths = resolveNodeProviderRuntimePaths(context.env);
  if (!paths) throw new Error("The Local Host provider configuration paths are unavailable.");
  const ports = createLocalHostServiceEncryption(context.env, platform);
  const encryption = ports.phone;
  const localHostAgent = createHeadlessLocalHostAgent({
    credentialEncryption: ports.provider,
    orvletBuiltinProviderConfigFilePath: paths.orvletBuiltinFilePath,
  });
  const log = createServiceLogger("phone-service");
  const logger = { info: (...args: unknown[]) => log.info(undefined, ...args), warn: (...args: unknown[]) => log.warn(undefined, ...args) };
  let controller: RemoteControlController | undefined;
  const host = createRemoteControlLocalHost({
    agent: localHostAgent.agent,
    workspaces: options.workspaces.map((workspacePath) => ({ workspacePath })),
    format: ({ id }, values) => (permissionMessages[id] ?? "Review this request on your host.").replace(/\{(\w+)\}/g, (_match, key: string) => String(values?.[key] ?? "")),
    now: Date.now,
    sentMessages: () => controller?.sentMessages() ?? [],
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const home = context.env.ORVLET_DATA_BASE_DIR?.trim() || context.env.HOME;
    if (!home) throw new Error("The service home is unavailable.");
    controller = new RemoteControlController({
      store: new RemoteControlStore(join(home, ".orvlet", "v2", "remote-control.json"), encryption),
      relay: host.relay,
      listInterfaces: () => listRemoteControlInterfaces(networkInterfaces()),
      encryptionAvailable: async () => {
        const probe = "orvlet-phone-service-admission";
        return await encryption.decrypt(await encryption.encrypt(probe)) === probe;
      },
      // The optional PR panel must not start an implicit external GitHub request from the service.
      runGh: async () => { throw new Error("Pull request lookup is unavailable in the background service."); },
      onStateChanged: () => {}, logger, now: Date.now,
      hostInfo: () => ({ name: "Orvlet service", version: context.version }),
    });
    await controller.initialize({ start: false });
    if (options.lan) context.stderr.write(`Warning: paired devices can reach this service on ${options.address}. Only share the pairing code with devices you trust.\n`);
    const state = await controller.configure({ enabled: true, address: options.address, port: options.port });
    if (!state.running) throw new Error(platform === "linux" && state.available === false
      ? LINUX_SECRET_SERVICE_UNAVAILABLE_MESSAGE
      : state.error || "The phone listener could not start.");
    await controller.setStartProjects(options.workspaces.map((workspace) => ({ workspace, remote: false, name: workspace })));
    await host.refresh();
    const paired = await controller.startPairing();
    context.stdout.write(`Phone page: ${paired.url}\nPairing code: ${paired.pairing?.code ?? "unavailable"}\n`);
    timer = setInterval(() => { void host.refresh().catch((error: unknown) => logger.warn("Task list refresh failed", error)); }, 1000);
    await new Promise<void>((done) => {
      if (context.stopSignal?.aborted) { done(); return; }
      const stop = () => { process.off("SIGTERM", stop); process.off("SIGINT", stop); context.stopSignal?.removeEventListener("abort", stop); done(); };
      process.once("SIGTERM", stop); process.once("SIGINT", stop); context.stopSignal?.addEventListener("abort", stop, { once: true });
    });
    return 0;
  } finally {
    if (timer) clearInterval(timer);
    await controller?.shutdown();
    host.dispose();
    await localHostAgent.dispose();
  }
}
