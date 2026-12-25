// Run with: pnpm exec tsx --test tests/desktop-window-startup-env.test.ts
// specs/touch-id-ssh-auth.md ("Orvlet's own commands"): a window's Local Host gets its environment
// when it spawns. The real spawnHostWhenRuntimeEnvironmentReady runs with Electron and the window
// chrome replaced by stubs (module hooks); the patch prepared earlier is finalized at spawn time.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") return { url: "stub:electron", shortCircuit: true };
    if (context.parentURL?.includes("/desktopWindowStartup.") && specifier === "./desktopWindowChrome.js") {
      return { url: "stub:chrome", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:electron") return { format: "module", source: "export default {};", shortCircuit: true };
    if (url === "stub:chrome") return { format: "module", source: "export function revealDesktopWindow() { return true; }", shortCircuit: true };
    return nextLoad(url, context);
  },
});

const silent = { info: () => undefined, warn: () => undefined };
const win = { isDestroyed: () => false } as unknown as import("electron").BrowserWindow;

test("the gate started after the environment was prepared is applied when the Host spawns", async () => {
  const { spawnHostWhenRuntimeEnvironmentReady } = await import("../packages/desktop/src/main/desktopWindowStartup.ts");
  const { applySshAuthSockGate, SSH_AUTH_SOCK_GATE_ENV } = await import("../packages/shared/src/sshTouchIdAgent.ts");
  const gatePath = "/Users/me/.orvlet/v2/run/ssh-agent/agent.sock";
  // Main's environment, as the gate changes it; the patch was prepared before (like the first window's, at import).
  const mainEnv: Record<string, string | undefined> = { SSH_AUTH_SOCK: "/private/tmp/launchd/Listeners" };
  let gateStarted: () => void = () => undefined;
  const gateReady = new Promise<void>((resolve) => (gateStarted = resolve));
  const spawned: Array<Record<string, string>> = [];
  const spawnOnce = () =>
    spawnHostWhenRuntimeEnvironmentReady({
      win,
      label: "main",
      logger: silent,
      runtimeProcessEnvPatchPromise: Promise.resolve({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/private/tmp/launchd/Listeners" }),
      runtimeProcessEnvFallbackPatch: {},
      finalizeRuntimeProcessEnvPatch: async (patch) => {
        await gateReady;
        return applySshAuthSockGate(patch, mainEnv, gatePath);
      },
      isCurrent: () => true,
      spawn: (patch) => spawned.push(patch),
      registerCancel: () => undefined,
      reason: "test",
    });

  await spawnOnce();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned.length, 0, "the Host waits until the gate has started");
  mainEnv[SSH_AUTH_SOCK_GATE_ENV] = gatePath;
  gateStarted();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(spawned, [{ PATH: "/usr/bin", SSH_AUTH_SOCK: gatePath, [SSH_AUTH_SOCK_GATE_ENV]: gatePath }]);

  // Turned off later: a Host started afterwards uses the user's own agent again.
  delete mainEnv[SSH_AUTH_SOCK_GATE_ENV];
  await spawnOnce();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(spawned[1], { PATH: "/usr/bin", SSH_AUTH_SOCK: "/private/tmp/launchd/Listeners" });
});

test("a failing finalize step still spawns the Host with the prepared patch", async () => {
  const { spawnHostWhenRuntimeEnvironmentReady } = await import("../packages/desktop/src/main/desktopWindowStartup.ts");
  const spawned: Array<Record<string, string>> = [];
  await spawnHostWhenRuntimeEnvironmentReady({
    win,
    label: "main",
    logger: silent,
    runtimeProcessEnvFallbackPatch: { PATH: "/bin" },
    finalizeRuntimeProcessEnvPatch: async () => {
      throw new Error("no gate");
    },
    isCurrent: () => true,
    spawn: (patch) => spawned.push(patch),
    registerCancel: () => undefined,
    reason: "test",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(spawned, [{ PATH: "/bin" }]);
});
