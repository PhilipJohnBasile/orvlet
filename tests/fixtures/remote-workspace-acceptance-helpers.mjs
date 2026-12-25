// A real SSH remote workspace for desktop acceptance fixtures. An unprivileged sshd on 127.0.0.1
// with its own keys and HOME (startRemoteClipsSshd), the remote user's provider configuration
// pointing at a scripted loopback model, and the desktop's real SSH dialog. Neither ~/.ssh nor
// ~/.orvlet is read or written. Needs the remote asset release for this app version
// (`pnpm --dir packages/desktop run prepare:remote-assets`).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ownedRemoteProcesses, readPersistedRemoteIdentity, startRemoteClipsSshd } from "./wave20-remote-clips-helpers.mjs";

export const remoteAcceptanceRequested = process.env.ORVLET_ACCEPT_REMOTE === "1";

/**
 * The desktop copies its provider configuration to the remote Host on connect and leaves out
 * providers on loopback addresses (`withoutMachineLocalProviders`), since 127.0.0.1 would name the
 * remote machine. To give the remote agent the scripted model, the provider is addressed by this
 * Mac's own LAN address through a relay that forwards to the loopback model and refuses every
 * connection that does not come from this Mac.
 */
export async function startLanRelay(targetPort) {
  const { networkInterfaces } = await import("node:os");
  const { createServer, connect } = await import("node:net");
  const host = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
  assert.ok(host, "a non-loopback IPv4 address on this Mac");
  const own = new Set([host, "127.0.0.1", "::ffff:127.0.0.1", `::ffff:${host}`]);
  let refused = 0;
  const server = createServer((socket) => {
    if (!own.has(socket.remoteAddress ?? "")) {
      refused += 1;
      socket.destroy();
      return;
    }
    const upstream = connect(targetPort, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  return { host, port: server.address().port, refused: () => refused, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

/** Starts the sshd and writes `files` (relative paths) into the remote workspace. The remote gets its providers from the desktop on connect. */
export async function startRemoteWorkspace({ output, files = {} }) {
  await mkdir(output, { recursive: true });
  const sshd = await startRemoteClipsSshd({ output, fileName: "README.md", originalText: "Remote acceptance workspace\n" });
  for (const [relative, text] of Object.entries(files)) {
    await mkdir(dirname(join(sshd.workspace, relative)), { recursive: true });
    await writeFile(join(sshd.workspace, relative), text);
  }
  return sshd;
}

/** Connects through the real SSH dialog and returns the persisted remote workspace identity. */
export async function connectRemoteWorkspace(page, sshd, home, output) {
  await page.getByTestId("project-add").click();
  await page.getByRole("menuitem", { name: "Remote connection", exact: true }).click();
  const dialog = page.getByTestId("ssh-dialog");
  await dialog.waitFor();
  await dialog.getByTestId("remote-kind-ssh").click();
  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await dialog.getByTestId("ssh-host-input").fill("127.0.0.1");
  await dialog.getByTestId("ssh-port-input").fill(String(sshd.port));
  await dialog.getByTestId("ssh-username-input").fill(sshd.username);
  await dialog.getByTestId("ssh-auth-private-key").click();
  await dialog.getByTestId("ssh-private-key-input").fill(sshd.clientKey);
  await dialog.getByRole("button", { name: "Start connection", exact: true }).click();
  // The host-key prompt is a confirm dialog layered over the SSH dialog.
  // The prompt can be rendered in any window of the app; find the one that shows it.
  const trust = await (async () => {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      for (const candidate of [page, ...(page.context().pages?.() ?? [])]) {
        const button = candidate.getByText("Trust and connect", { exact: true });
        if (await button.count().catch(() => 0)) return { button: button.first(), view: candidate };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const text = await page.evaluate(() => document.body.innerText).catch(() => "");
    throw new Error(`No host-key prompt found; page text: ${text.slice(0, 400)}`);
  })();
  const shown = await trust.view.evaluate(() => document.body.innerText).catch(() => "");
  assert.ok(shown.replace(/\s+/gu, "").includes(sshd.fingerprint), "the host-key prompt shows this sshd's fingerprint");
  await page.screenshot({ path: join(output, "remote-ssh-host-trust.png"), fullPage: true });
  await trust.button.click();
  const path = dialog.getByPlaceholder("Enter path", { exact: true });
  try {
    await path.waitFor({ timeout: 120_000 });
  } catch (error) {
    // Evidence: what the connection dialog and the toasts said after the host key was trusted.
    const dialogText = await dialog.innerText().catch(() => "(no dialog)");
    const toastText = await page.locator("#orvlet-toast-host").innerText().catch(() => "");
    await page.screenshot({ path: join(output, "remote-ssh-after-trust-timeout.png"), fullPage: true }).catch(() => {});
    throw new Error(`${error.message}; dialog text ${JSON.stringify(dialogText.slice(0, 4000))}; toasts ${JSON.stringify(toastText.slice(0, 300))}`);
  }
  await path.fill(sshd.workspace);
  await dialog.getByRole("button", { name: "Go", exact: true }).click();
  await dialog.getByRole("button", { name: "row1053-directory-proof", exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Select this directory", exact: true }).click();
  await dialog.waitFor({ state: "hidden", timeout: 60_000 });
  const identity = await readPersistedRemoteIdentity(home, sshd);
  assert.ok(identity.workspaceIdentity.startsWith("remote:ssh:127.0.0.1:"));
  return identity;
}

/** Evidence that the remote Host and agent run as processes under the sshd's HOME. */
export async function remoteProcessEvidence(sshd) {
  const processes = await ownedRemoteProcesses(sshd.home);
  return {
    acceptedPublicKey: /Accepted publickey/u.test(sshd.log()),
    remoteServer: processes.some((entry) => entry.command.includes("orvlet-server.cjs")),
    remoteAgent: processes.some((entry) => entry.command.includes("orvlet.cjs")),
    processCount: processes.length,
  };
}

/** Stops the sshd and its remote processes and removes its directory. */
export async function stopRemoteWorkspace(sshd, output) {
  if (!sshd) return;
  if (output) {
    // Keep the remote Host's own logs (disposable HOME) with the receipt before removing it.
    const { cp } = await import("node:fs/promises");
    await cp(join(sshd.home, ".orvlet"), join(output, "remote-orvlet"), {
      recursive: true,
      filter: (source) => !/\/server\/|\.db/u.test(source),
    }).catch(() => {});
  }
  await sshd.stop().catch(() => {});
  await sshd.cleanup().catch(() => {});
}
