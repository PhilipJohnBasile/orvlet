// Electron Main of the multi-guest co-editing acceptance (specs/collab-coediting-multi-guest-row1247.md).
// The real collab Main glue (`installCollab`: controller, HTTPS listener, IPC handlers) serves one
// sharing window that runs the real preload and HostCoeditSession, and two guest windows that load
// the real guest pages (`/` to join with a host-issued code, then `/coedit`) over loopback HTTPS.
// The guests' certificate is accepted only when its SHA-256 fingerprint equals the one the host shows.
// All three type at the same time; the run passes only when all three texts are identical.
import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow } from "electron";
import { installCollab } from "../../packages/desktop/src/main/collab/collabMain.js";

const directory = process.env.ORVLET_COLLAB_FIXTURE_DIR!;
assert.ok(directory && directory.includes("orvlet-collab-multi-guest-"));
assert.equal(process.env.HOME, join(directory, "home"));
app.setPath("userData", join(directory, "chromium"));

const log: string[] = [];
const note = (line: string) => {
  log.push(`${new Date().toISOString()} ${line}`);
  console.log(`[collab-fixture] ${line}`);
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, label: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T = await read();
  while (!ok(last)) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last)}`);
    await delay(40);
    last = await read();
  }
  return last;
}

let expectedFingerprint = "";
let origin = "";
const certificateChecks: { url: string; accepted: boolean }[] = [];
app.on("certificate-error", (event, _webContents, url, _error, certificate, callback) => {
  let fingerprint = "";
  try {
    fingerprint = new X509Certificate(certificate.data).fingerprint256;
  } catch {
    fingerprint = "";
  }
  const accepted = Boolean(origin) && url.startsWith(origin) && fingerprint === expectedFingerprint;
  certificateChecks.push({ url: new URL(url).pathname, accepted });
  if (accepted) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

let hostWindow: BrowserWindow | null = null;
let collab: { shutdown(): Promise<void> } | null = null;

async function run() {
  await app.whenReady();
  hostWindow = new BrowserWindow({
    show: false,
    webPreferences: { preload: join(directory, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  collab = installCollab({
    logger: { info: (...args) => note(args.map(String).join(" ")), warn: (...args) => note(`WARN ${args.map(String).join(" ")}`) },
    listMainWindows: () => (hostWindow && !hostWindow.isDestroyed() ? [hostWindow] : []),
  });
  hostWindow.webContents.on("console-message", (details) => note(`host console: ${details.message}`));
  await hostWindow.loadFile(join(directory, "host.html"));
  const host = <T>(script: string) => hostWindow!.webContents.executeJavaScript(script, true) as Promise<T>;
  await until(() => host<boolean>("document.body.dataset.ready === 'true'"), Boolean, "the sharing window");

  const port = await freePort();
  const started = await host<{ sessionId?: string; fingerprint?: string; url?: string; error?: string }>(`collabHost.start(${port})`);
  assert.ok(started.url, `sharing did not start: ${started.error}`);
  expectedFingerprint = started.fingerprint!;
  origin = started.url!.replace(/\/$/u, "");
  note(`sharing on ${origin} fingerprint ${expectedFingerprint.slice(0, 11)}…`);

  const initialText = "export function greet(name: string) {\n  return `Hello, ${name}`;\n}\n";
  assert.equal(await host<boolean>(`collabHost.openDoc(${JSON.stringify(initialText)})`), true, "the host opened the co-edited file");

  const guests: { name: string; window: BrowserWindow; js: <T>(script: string) => Promise<T> }[] = [];
  const joinGuest = async (name: string, code: string) => {
    const window = new BrowserWindow({ show: false, webPreferences: { partition: `guest-${name}`, contextIsolation: true, sandbox: true } });
    window.webContents.on("console-message", (details) => note(`${name} console: ${details.message}`));
    await window.loadURL(`${origin}/`);
    const js = <T>(script: string) => window.webContents.executeJavaScript(script, true) as Promise<T>;
    await until(() => js<boolean>("Boolean(document.getElementById('code'))"), Boolean, `${name}'s join form`);
    await js(`(() => {
      document.getElementById('code').value = ${JSON.stringify(code)};
      document.getElementById('name').value = ${JSON.stringify(name)};
      document.querySelector('form').requestSubmit();
    })()`);
    await until(() => js<string | null>("sessionStorage.getItem('orvlet-collab-token')"), (token) => typeof token === "string" && token.startsWith("orv1."), `${name}'s token`);
    await window.loadURL(`${origin}/coedit`);
    guests.push({ name, window, js });
    note(`${name} joined and opened /coedit`);
  };

  const firstCode = await host<string | null>("collabHost.code()");
  assert.ok(firstCode, "a first single-use code");
  await joinGuest("Alice", firstCode);
  assert.equal(await host<string | null>("collabHost.code()"), null, "the first code is spent at join");
  const secondCode = await host<string | null>("collabHost.renewCode()");
  assert.ok(secondCode && secondCode !== firstCode, "the host issued a second code while Alice is connected");
  await joinGuest("Bob", secondCode);
  const joined = await host<{ id: string; name: string; allowPrompts: boolean }[]>("collabHost.guests()");
  assert.deepEqual(joined.map((guest) => [guest.name, guest.allowPrompts]), [["Alice", false], ["Bob", false]]);

  const areaValue = (guest: (typeof guests)[number]) =>
    guest.js<string | null>("(() => { const a = document.getElementById('coedit-text'); return a && !a.disabled ? a.value : null; })()");
  const snapshot = async () => ({ host: await host<string | null>("collabHost.text()"), alice: await areaValue(guests[0]!), bob: await areaValue(guests[1]!) });
  const converged = (value: { host: string | null; alice: string | null; bob: string | null }) =>
    value.host !== null && value.host === value.alice && value.host === value.bob;
  await until(snapshot, (value) => converged(value) && value.host === initialText, "both guests' initial sync");
  note("initial sync converged");

  // Real typing: each guest's textarea gets focus and the caret, then Chromium inserts text as an
  // input event (webContents.insertText), exactly as typed characters reach the page.
  const placeCaret = (guest: (typeof guests)[number], where: "start" | "end") =>
    guest.js(`(() => { const a = document.getElementById('coedit-text'); a.focus(); const at = ${where === "start" ? 0 : "a.value.length"}; a.setSelectionRange(at, at); a.dispatchEvent(new Event('select')); })()`);
  await placeCaret(guests[0]!, "start");
  await placeCaret(guests[1]!, "start");
  const rounds = 24;
  const typing = Date.now();
  for (let index = 0; index < rounds; index += 1) {
    // Same position for both guests (the file's start), the host at the end, all at once.
    await Promise.all([
      guests[0]!.window.webContents.insertText("A"),
      guests[1]!.window.webContents.insertText("B"),
      host(`collabHost.insert(Number.MAX_SAFE_INTEGER, "H")`),
    ]);
    await delay(index % 3 === 0 ? 0 : 15);
  }
  // Separate positions: Alice at the end, Bob inside the function body, concurrently.
  await placeCaret(guests[0]!, "end");
  await guests[1]!.js(`(() => { const a = document.getElementById('coedit-text'); a.focus(); const at = a.value.indexOf('return'); a.setSelectionRange(at, at); a.dispatchEvent(new Event('select')); })()`);
  await Promise.all([
    (async () => {
      for (const ch of "// alice was here\n") await guests[0]!.window.webContents.insertText(ch);
    })(),
    (async () => {
      for (const ch of "/* bob */ ") await guests[1]!.window.webContents.insertText(ch);
    })(),
    (async () => {
      for (let index = 0; index < 8; index += 1) {
        await host(`collabHost.insert(0, "h")`);
        await delay(5);
      }
    })(),
  ]);
  const final = await until(snapshot, converged, "host, Alice and Bob to converge after concurrent typing", 30_000).catch(async (error: unknown) => {
    for (const guest of guests) {
      note(`${guest.name} status: ${await guest.js<string>("document.getElementById('coedit-status').textContent")}`);
    }
    throw error;
  });
  const convergeMs = Date.now() - typing;
  const count = (text: string, ch: string) => [...text].filter((value) => value === ch).length;
  const text = final.host!;
  assert.equal(count(text, "A") - count(initialText, "A"), rounds, "every character Alice typed at the shared position is present once");
  assert.equal(count(text, "B") - count(initialText, "B"), rounds, "every character Bob typed at the shared position is present once");
  assert.equal(count(text, "H") - count(initialText, "H"), rounds);
  assert.ok(text.includes("// alice was here\n"));
  assert.ok(text.includes("/* bob */ return"));
  assert.ok(text.startsWith("hhhhhhhh"));
  note(`converged on ${text.length} characters in ${convergeMs} ms`);

  // Awareness: each guest sees the other with the authenticated label; the host sees both.
  const hostNames = await until(() => host<string[]>("collabHost.awarenessNames()"), (names) => names.join() === "Alice (guest),Bob (guest)", "authenticated awareness labels on the host");
  const peersText = (guest: (typeof guests)[number]) => guest.js<string>("document.getElementById('coedit-peers').textContent");
  const alicePeers = await until(() => peersText(guests[0]!), (value) => value.includes("Bob (guest)") && value.includes("Host"), "Alice seeing Bob");
  const bobPeers = await until(() => peersText(guests[1]!), (value) => value.includes("Alice (guest)") && value.includes("Host"), "Bob seeing Alice");

  // Removing Alice ends only Alice: Bob keeps editing the same open document with the host.
  const aliceId = joined.find((guest) => guest.name === "Alice")!.id;
  const remaining = await host<string[]>(`collabHost.removeGuest(${JSON.stringify(aliceId)})`);
  assert.deepEqual(remaining, ["Bob"]);
  const aliceStatus = await until(
    () => guests[0]!.js<string>("document.getElementById('coedit-status').textContent"),
    (value) => value === "You are no longer in this session.",
    "Alice's page to show the removal",
  );
  assert.deepEqual(await host("collabHost.docOpen()"), { docId: "doc-multi-guest-electron", name: "shared.ts" });
  await placeCaret(guests[1]!, "end");
  for (const ch of "// bob after Alice left\n") await guests[1]!.window.webContents.insertText(ch);
  const afterRemoval = await until(
    async () => ({ host: await host<string | null>("collabHost.text()"), bob: await areaValue(guests[1]!) }),
    (value) => value.host !== null && value.host === value.bob && value.host.endsWith("// bob after Alice left\n"),
    "Bob and the host after Alice was removed",
  );
  const hostNamesAfter = await until(() => host<string[]>("collabHost.awarenessNames()"), (names) => names.join() === "Bob (guest)", "Alice's cursor to disappear on the host");
  assert.deepEqual(await host("collabHost.ended()"), [], "the host's Y.Doc kept running");

  await host("collabHost.stop()");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const receipt = {
    passed: true,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    pid: process.pid,
    origin,
    fingerprintVerifiedByGuests: certificateChecks.length > 0 && certificateChecks.every((check) => check.accepted),
    certificateChecks: certificateChecks.length,
    guests: joined.map((guest) => guest.name),
    successiveCodes: { firstSpentAtJoin: true, secondDiffers: true },
    concurrentTyping: { rounds, sameStartPositionChars: { A: rounds, B: rounds }, hostChars: rounds + 8, convergeMs },
    converged: { length: text.length, sha256: digest(text), hostEqualsAlice: final.host === final.alice, hostEqualsBob: final.host === final.bob },
    finalText: text,
    awareness: { host: hostNames, alice: alicePeers, bob: bobPeers },
    removal: { remaining, aliceStatus, bobConvergedAfter: afterRemoval.host === afterRemoval.bob, hostAwarenessAfter: hostNamesAfter },
    log,
  };
  await writeFile(join(directory, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  note("receipt written");
}

const guard = setTimeout(() => {
  console.error("[collab-fixture] timed out");
  app.exit(3);
}, 120_000);
run()
  .then(async () => {
    clearTimeout(guard);
    await collab?.shutdown();
    app.exit(0);
  })
  .catch(async (error: unknown) => {
    clearTimeout(guard);
    console.error("[collab-fixture] FAILED", error);
    await writeFile(join(directory, "failure.json"), `${JSON.stringify({ passed: false, error: String(error), log }, null, 2)}\n`).catch(() => {});
    await collab?.shutdown().catch(() => {});
    app.exit(1);
  });
