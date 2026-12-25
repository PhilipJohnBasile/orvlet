// Real desktop acceptance for specs/collab-coediting-multi-guest-row1247.md. The built Orvlet app is the
// host: a task answered by a scripted loopback model, `/collab`, the Share dialog (This Mac only, a
// chosen port), New code between guests, the file editor's Co-edit, CodeMirror typing and Remove for
// one guest. Two scripted guests are the guest page's own client module (CoeditGuestClient) over
// loopback HTTPS; each pins the certificate only after its SHA-256 fingerprint equals the one the host
// dialog shows. Host and both guests type at the same time and must converge on identical text.
// Run from the repository root (after building packages/desktop) with:
//   node --import tsx tests/fixtures/collab-multi-guest-real-app.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import { connect, checkServerIdentity } from "node:tls";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { CoeditGuestClient } from "../../packages/desktop/src/renderer/collab-guest/coeditClient.ts";
import { Y } from "../../packages/shared/src/collab-coedit-peer.ts";
import { launchWave20Desktop, prepareWave20Home, waitFor } from "./wave20-editor-library-helpers.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const desktopPath = join(sourceRoot, "packages/desktop");
const FILE = "shared.ts";
const INITIAL = "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n";
const model = await startFakeModel([{ text: ["Ready to share."] }]);
const fixture = await prepareWave20Home(model.port, FILE, INITIAL);
const output = join(fixture.home, "collab-evidence");
await mkdir(output, { recursive: true });

const report = { directory: fixture.home, scope: "Built Orvlet app as host, two scripted loopback guests, scripted local model", checks: [], pageErrors: [], passed: false };
const check = (text) => {
  report.checks.push(text);
  console.log(`collab: ${text}`);
};
const logs = [];
let app;
let page;
let pid;
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
};
const watchdog = setTimeout(kill, 300_000);
process.once("exit", kill);

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

/** Reads the listener's certificate without trusting it, and returns it only if its fingerprint is the shown one. */
function pinCertificate(port, shownFingerprint) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false, servername: undefined }, () => {
      const peer = socket.getPeerX509Certificate();
      socket.end();
      if (!peer) return reject(new Error("no certificate"));
      if (peer.fingerprint256 !== shownFingerprint) return reject(new Error("fingerprint mismatch"));
      resolve(peer.toString());
    });
    socket.once("error", reject);
  });
}

function call(port, ca, { method = "GET", path, token, body, signal }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        ca,
        agent: false,
        checkServerIdentity: (_host, cert) => checkServerIdentity("127.0.0.1", cert),
        headers: {
          host: `127.0.0.1:${port}`,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { "content-type": "application/json" } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          let parsed = null;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            parsed = null;
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.on("error", reject);
    signal?.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    if (payload) request.write(payload);
    request.end();
  });
}

function editorText() {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-line')].map((line) => line.textContent).join("\n"),
  );
}

async function openDialog() {
  if (await page.getByTestId("collab-dialog").isVisible().catch(() => false)) return page.getByTestId("collab-dialog");
  await page.getByTestId("collab-bar").getByRole("button", { name: "Open", exact: true }).click();
  await page.getByTestId("collab-dialog").waitFor();
  return page.getByTestId("collab-dialog");
}

async function closeDialog() {
  await page.keyboard.press("Escape");
  await page.getByTestId("collab-dialog").waitFor({ state: "hidden" });
}

const guests = [];
try {
  console.log("Collab multi-guest real-app directory:", fixture.home);
  app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name: "Orvlet collab multi-guest", onApp: (launched) => (pid = launched.process().pid) });
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await waitFor(async () => {
    for (const candidate of app.windows()) if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    return false;
  }, "the real desktop window", 60_000);
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));

  // A real task (the scripted model answers once), then `/collab` from its composer.
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Prepare a task to share.");
  await composer.press("Enter");
  await page.getByText("Ready to share.").first().waitFor({ timeout: 60_000 });
  check("a real task answered through the window's Local Host and the scripted model");
  await composer.fill("/collab");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  const dialog = page.getByTestId("collab-dialog");
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /Up to four people/u);
  await page.getByTestId("collab-address").click();
  await page.getByRole("option", { name: /This Mac only: 127\.0\.0\.1/u }).click();
  const port = await freePort();
  await dialog.getByLabel("Port").fill(String(port));
  await page.getByTestId("collab-start").click();
  await page.getByTestId("collab-code").waitFor();
  const url = (await page.getByTestId("collab-url").innerText()).trim();
  assert.equal(url, `https://127.0.0.1:${port}/`);
  const fingerprint = /([0-9A-F]{2}(?::[0-9A-F]{2}){31})/u.exec(await dialog.innerText())?.[1];
  assert.ok(fingerprint, "the dialog shows the SHA-256 fingerprint");
  const ca = await pinCertificate(port, fingerprint);
  check("sharing started on This Mac only; the guests pinned the certificate after matching the dialog's fingerprint");

  const joinGuest = async (name) => {
    const code = (await page.getByTestId("collab-code").innerText()).trim();
    const reply = await call(port, ca, { method: "POST", path: "/api/v1/join", body: { code, name } });
    assert.equal(reply.status, 200, `${name} joined: ${JSON.stringify(reply.body)}`);
    return { name, code, token: reply.body.token, id: reply.body.guest.id };
  };
  const alice = await joinGuest("Alice");
  await dialog.getByTestId("collab-guest").filter({ hasText: "Alice" }).waitFor();
  assert.equal(await page.getByTestId("collab-code").count(), 0, "the spent code is gone from the dialog");
  await dialog.getByRole("button", { name: "New code", exact: true }).click();
  await page.getByTestId("collab-code").waitFor();
  const bob = await joinGuest("Bob");
  assert.notEqual(bob.code, alice.code);
  await dialog.getByTestId("collab-guest").filter({ hasText: "Bob" }).waitFor();
  assert.match(await dialog.innerText(), /Guests \(2 of 4\)/u);
  // Row 1477 replaced the "Let <guest> send prompts" switch with a per-guest role group
  // (CollabDialog.tsx collab-guest-role): a fresh guest cannot ask the AI yet, so Bob is
  // not a contributor. See specs/wave4-electron-fixture-fixes-rows1247-1577-1578.md.
  const bobRoles = dialog.getByTestId("collab-guest").filter({ hasText: "Bob" }).getByTestId("collab-guest-role");
  assert.equal(await bobRoles.getAttribute("aria-label"), "Role of Bob");
  assert.equal(await bobRoles.getByTestId("collab-role-contributor").getAttribute("aria-pressed"), "false", "a fresh guest is not a contributor (cannot send prompts)");
  const pressedRoles = [];
  for (const role of ["viewer", "commenter", "contributor"]) {
    if ((await bobRoles.getByTestId(`collab-role-${role}`).getAttribute("aria-pressed")) === "true") pressedRoles.push(role);
  }
  assert.equal(pressedRoles.length, 1, `exactly one role is pressed for Bob (${pressedRoles.join(",")})`);
  await page.screenshot({ path: join(output, "dialog-two-guests.png") });
  check("Alice and Bob joined with successive host-issued single-use codes; the dialog lists both");
  await closeDialog();
  assert.match(await page.getByTestId("collab-bar").innerText(), /Shared with Alice, Bob/u);

  // The host opens the file and starts co-editing from the file editor.
  const project = page.getByTestId(`workspace-item-${fixture.workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: FILE }).click();
  const editor = page.getByTestId("file-editor-content");
  await editor.waitFor({ timeout: 45_000 });
  await page.getByTestId("file-editor-coedit").click();
  await page.getByTestId("file-editor-coedit-status").filter({ hasText: "Co-editing with Alice, Bob" }).waitFor();
  check("the host's file editor started co-editing; its status names both guests");

  for (const guest of [alice, bob]) {
    const transport = {
      get: (path, signal) => call(port, ca, { path: `/api/v1/${path}`, token: guest.token, signal }),
      post: (path, body) => call(port, ca, { method: "POST", path: `/api/v1/${path}`, token: guest.token, body }),
    };
    const ended = [];
    const client = new CoeditGuestClient(transport, { name: `${guest.name} (claims to be Host)`, color: "#000" }, { onEnded: (reason) => ended.push(reason) });
    const loop = new AbortController();
    void client.run(loop.signal);
    guests.push({ ...guest, client, loop, ended });
  }
  const texts = async () => ({ host: await editorText(), alice: guests[0].client.peer?.text.toString() ?? null, bob: guests[1].client.peer?.text.toString() ?? null });
  const same = (value) => value.host === value.alice && value.host === value.bob;
  await waitFor(async () => same(await texts()) && (await editorText()) === INITIAL, "both guests' initial sync");
  check("both guests received the host's text");

  // Everyone types at once: Alice and Bob at the start of the file, the host at the start of line 2.
  await editor.click();
  await page.keyboard.press("Meta+ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  const rounds = 20;
  const typeGuest = async (guest, ch) => {
    for (let index = 0; index < rounds; index += 1) {
      guest.client.peer.text.insert(0, ch);
      await delay(12);
    }
  };
  const started = Date.now();
  await Promise.all([typeGuest(guests[0], "A"), typeGuest(guests[1], "B"), page.keyboard.type("H".repeat(rounds), { delay: 12 })]);
  const converged = await waitFor(async () => {
    const value = await texts();
    return same(value) ? value : false;
  }, "host and both guests to converge", 30_000);
  const count = (text, ch) => [...text].filter((value) => value === ch).length;
  assert.equal(count(converged.host, "A") - count(INITIAL, "A"), rounds);
  assert.equal(count(converged.host, "B") - count(INITIAL, "B"), rounds);
  assert.equal(count(converged.host, "H") - count(INITIAL, "H"), rounds);
  report.convergence = {
    ms: Date.now() - started,
    length: converged.host.length,
    sha256: createHash("sha256").update(converged.host).digest("hex"),
    text: converged.host,
  };
  check(`host CodeMirror, Alice and Bob converged on identical text (${converged.host.length} characters)`);

  // The host sees both guests' cursors with their authenticated names, not the names they claimed.
  // Each guest puts its cursor somewhere real (Yjs relative positions, as the guest page does).
  for (const [index, guest] of guests.entries()) {
    const { peer } = guest.client;
    const at = Y.createRelativePositionFromTypeIndex(peer.text, 5 + index * 10);
    peer.awareness.setLocalStateField("cursor", { anchor: Y.relativePositionToJSON(at), head: Y.relativePositionToJSON(at) });
  }
  const labels = await waitFor(async () => {
    const value = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-ySelectionInfo')].map((node) => node.textContent).sort().join("|"),
    );
    return value.includes("Alice (guest)") && value.includes("Bob (guest)") ? value : false;
  }, "authenticated cursor labels in the host editor");
  report.cursorLabels = labels;
  assert.ok(!labels.includes("claims to be Host"), "a guest's self-chosen name is never drawn");
  check(`the host editor draws both guests' cursors with authenticated labels (${labels})`);
  const peerNames = (client) => [...client.peer.awareness.getStates().entries()].filter(([id]) => id !== client.peer.doc.clientID).map(([, state]) => state.user?.name).sort();
  await waitFor(() => peerNames(guests[0].client).includes("Bob (guest)") && peerNames(guests[1].client).includes("Alice (guest)"), "each guest seeing the other");
  report.guestAwareness = { alice: peerNames(guests[0].client), bob: peerNames(guests[1].client) };
  check("each guest sees the host and the other guest with authenticated labels");
  await page.screenshot({ path: join(output, "editor-converged.png") });

  // Remove Bob from the dialog: Bob's client ends, Alice keeps co-editing the same file.
  const reopened = await openDialog();
  await reopened.getByRole("button", { name: "Remove Bob", exact: true }).click();
  await waitFor(async () => (await reopened.getByTestId("collab-guest").count()) === 1, "Bob removed from the dialog");
  await waitFor(() => guests[1].ended.includes("You are no longer in this session."), "Bob's client to end");
  assert.equal((await call(port, ca, { path: "/api/v1/view", token: bob.token })).status, 401);
  await closeDialog();
  guests[0].client.peer.text.insert(guests[0].client.peer.text.length, "// Alice after Bob left\n");
  await waitFor(async () => (await editorText()).endsWith("// Alice after Bob left\n"), "Alice's edit after Bob was removed");
  await page.getByTestId("file-editor-coedit-status").filter({ hasText: "Co-editing with Alice." }).waitFor();
  check("removing Bob revoked only Bob; Alice kept co-editing the open file");

  for (const guest of guests) {
    guest.loop.abort();
    guest.client.destroy();
  }
  await page.getByTestId("collab-bar").getByRole("button", { name: "Stop sharing", exact: true }).click();
  await page.getByTestId("collab-bar").waitFor({ state: "hidden" });
  check("the host stopped sharing");
  const child = app.process();
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "clean Electron exit", 30_000);
  assert.equal(child.exitCode, 0);
  pid = undefined;
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
    await writeFile(join(output, "failure-ui.txt"), await page.locator("body").innerText().catch(() => ""));
  }
  throw error;
} finally {
  clearTimeout(watchdog);
  for (const guest of guests) {
    guest.loop.abort();
    guest.client.destroy();
  }
  if (app) await app.close().catch(() => {});
  kill();
  await model.close().catch(() => {});
  await writeFile(join(output, "receipt.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(output, "app.log"), logs.join(""));
  console.log("Collab multi-guest receipt:", join(output, "receipt.json"));
}
if (!report.passed) process.exitCode = 1;
