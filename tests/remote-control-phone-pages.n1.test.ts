// Run with: pnpm exec tsx --test tests/remote-control-phone-pages.n1.test.ts
// Lane n1-phone-sim: dictation (3157), view-only device stream (3162), picture-in-picture page code (3056) and the
// opt-in workspace, schedule and settings pages (3218-3220), through the real HTTPS listener with fake ports.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Script } from "node:vm";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import { DEFAULT_NOTIFICATION_PREFERENCES, notificationPreferencesPatchSchema } from "../packages/shared/src/notification-preferences.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { createRemoteDictation, looksLikeWav } from "../packages/desktop/src/main/remoteControl/remoteControlDictation.ts";
import { parseCsv, listZipEntries, mayHoldSecrets } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneFiles.ts";
import { parseUnifiedDiff, wordDiff } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneGit.ts";
import { createPhoneRoutes, STREAM_IDLE_MS, type PhoneRoutes } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneRoutes.ts";
import { createPhoneSchedulesHandler } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneSchedules.ts";
import { createPhoneSettingsHandler, readStartupDiagnostics } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneSettings.ts";
import { createPhoneWorkspace } from "../packages/desktop/src/main/remoteControl/remoteControlPhoneWorkspace.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { REMOTE_CONTROL_WEB_ASSETS } from "../packages/desktop/src/main/remoteControl/remoteControlWebAssets.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  raw: Buffer;
  headers: Record<string, string | string[] | undefined>;
}

function call(options: { port: number; ca: string; method?: string; path: string; token?: string; json?: unknown; data?: Uint8Array; contentType?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = options.json !== undefined ? Buffer.from(JSON.stringify(options.json)) : options.data;
    const request = httpsRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        ca: options.ca,
        headers: {
          host: `127.0.0.1:${options.port}`,
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.json !== undefined ? { "content-type": "application/json" } : {}),
          ...(options.data ? { "content-type": options.contentType ?? "application/octet-stream" } : {}),
          ...(payload ? { "content-length": String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const raw = Buffer.concat(chunks);
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(raw.toString()) as Record<string, unknown>;
          } catch {
            body = {};
          }
          resolve({ status: response.statusCode ?? 0, body, raw, headers: response.headers });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function wav(seconds = 1): Buffer {
  const samples = 16000 * seconds;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(16000, 24);
  buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

async function setUp(t: TestContext, phone: (home: string, controllerRef: () => RemoteControlController) => PhoneRoutes, scopes?: string[]) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-n1-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const port = await freePort();
  let controller!: RemoteControlController;
  const relay = new RemoteControlRelay({ now: Date.now, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true, sentMessages: () => controller.sentMessages() });
  controller = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "loopback", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: Date.now,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    phoneRoutes: phone(home, () => controller),
  });
  await controller.initialize();
  t.after(() => controller.shutdown());
  await controller.configure({ enabled: true, address: "127.0.0.1", port });
  const stored = JSON.parse(await readFile(join(home, "remote-control.json"), "utf8")) as { certificatePem: string };
  const pairing = await controller.startPairing(scopes);
  const paired = await call({ port, ca: stored.certificatePem, method: "POST", path: "/api/v1/pair", json: { code: pairing.pairing!.code, deviceName: "Phone" } });
  assert.equal(paired.status, 200);
  const deviceId = String((paired.body.device as { id: string }).id);
  const get = (path: string, token = String(paired.body.token)) => call({ port, ca: stored.certificatePem, path, token });
  const post = (path: string, json: unknown, token = String(paired.body.token)) => call({ port, ca: stored.certificatePem, method: "POST", path, token, json });
  return { controller, port, ca: stored.certificatePem, home, token: String(paired.body.token), deviceId, get, post };
}

test("page scripts parse, load in order and offer the new surfaces", () => {
  for (const name of ["/app.js", "/extras.js", "/advanced.js"]) assert.doesNotThrow(() => new Script(REMOTE_CONTROL_WEB_ASSETS[name]!.body), name);
  const index = REMOTE_CONTROL_WEB_ASSETS["/"]!.body;
  assert.ok(index.indexOf("/app.js") < index.indexOf("/extras.js"));
  const extras = REMOTE_CONTROL_WEB_ASSETS["/extras.js"]!.body;
  assert.match(extras, /requestPictureInPicture/u);
  assert.match(extras, /captureStream/u);
  assert.match(extras, /MAX_RECORD_MS = 300000/u);
  assert.match(extras, /track\.stop\(\)/u, "the microphone tracks are stopped on release");
  assert.match(extras, /pointerdown/u);
  assert.doesNotMatch(extras, /fetch\([^)]*stream[^)]*method: "POST"[^)]*input/u);
});

test("3157: dictation transcribes on the Mac with the chosen local model, inserts nothing itself, and refuses without one", async (t) => {
  const seen: Array<{ bytes: number; language?: string; model?: string }> = [];
  let engine: string = "localWhisper";
  let model: string | undefined = "/models/whisper";
  const dictation = createRemoteDictation({
    readSettings: async () => ({ voiceDictationEngine: engine, ...(model ? { voiceWhisperModelPath: model } : {}) }) as never,
    transcribe: async (audio, language, _signal, whisperModelPath) => {
      seen.push({ bytes: audio.length, ...(language ? { language } : {}), ...(whisperModelPath ? { model: whisperModelPath } : {}) });
      return "  hello from the phone  ";
    },
    now: Date.now,
  });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", dictation }));
  const send = (body: Uint8Array, type = "audio/wav") => call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/dictation", token: env.token, data: body, contentType: type });
  assert.deepEqual((await env.get("/api/v1/dictation")).body, { available: true, maxSeconds: 300 });
  const ok = await send(wav());
  assert.equal(ok.status, 200);
  assert.equal(ok.body.text, "hello from the phone");
  assert.deepEqual(seen, [{ bytes: 44 + 32000, model: "/models/whisper" }]);
  assert.equal((await send(Buffer.from("not a wav file, long enough to be an upload but not riff data at all......")) ).status, 400);
  assert.equal((await send(wav(), "application/json")).status, 415);
  assert.equal((await send(Buffer.alloc(10_000_001, 1))).status, 413, "over the 5 minute size is refused");
  model = undefined;
  const noModel = await send(wav());
  assert.equal(noModel.status, 409);
  assert.match(String(noModel.body.error), /No local speech model is installed/u);
  assert.equal(seen.length, 1, "nothing was transcribed without a model");
  engine = "onDevice";
  assert.match(String((await send(wav())).body.error), /No local speech model is chosen/u);
  engine = "localWhisper";
  model = "/models/whisper";
  for (let i = 0; i < 5; i++) assert.equal((await send(wav())).status, 200);
  assert.equal((await send(wav())).status, 429, "the per-device rate limit holds");
  const page = await call({ port: env.port, ca: env.ca, path: "/" });
  assert.match(String(page.headers["permissions-policy"]), /microphone=\(self\)/u, "the page origin may use the microphone");
  assert.match(String((await env.get("/api/v1/session")).headers["permissions-policy"]), /microphone=\(\)/u, "API responses keep it off");
  assert.equal(looksLikeWav(wav()), true);
});

test("3157: a device without the operate scope cannot send a recording", async (t) => {
  const dictation = createRemoteDictation({ readSettings: async () => ({ voiceDictationEngine: "senseVoice" }) as never, transcribeSenseVoice: async () => "x", now: Date.now });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", dictation }), ["orchestration:read"]);
  const reply = await call({ port: env.port, ca: env.ca, method: "POST", path: "/api/v1/dictation", token: env.token, data: wav(), contentType: "audio/wav" });
  assert.equal(reply.status, 403);
});

test("3162: the device stream is view only, capped at 4 frames a second, and closes", async (t) => {
  let captures = 0;
  let clock = 1_000_000;
  const routes = createPhoneRoutes({
    now: () => clock,
    newId: () => `0123abcd-0000-0000-0000-00000000000${captures}`,
    screens: {
      list: async () => ({ supported: true, notes: [], devices: [{ platform: "ios", id: "DEV-1", name: "iPhone Test", available: true }, { platform: "ios", id: "DEV-2", name: "Off", available: false, reason: "shut down" }] }),
      capture: async () => ({ ok: true, mimeType: "image/png", data: Buffer.from(`frame-${++captures}`).toString("base64"), capturedAt: clock }),
    },
  });
  const env = await setUp(t, () => routes);
  const list = await env.get("/api/v1/phone/devices");
  assert.equal((list.body.devices as unknown[]).length, 2);
  assert.equal((await env.post("/api/v1/phone/devices/streams", { deviceId: "DEV-2", platform: "ios" })).status, 404, "an unavailable device cannot be opened");
  const opened = await env.post("/api/v1/phone/devices/streams", { deviceId: "DEV-1", platform: "ios" });
  assert.equal(opened.status, 201);
  assert.equal(opened.body.viewOnly, true);
  const base = `/api/v1/phone/devices/streams/${String(opened.body.streamId)}`;
  const a = await env.get(`${base}/frame`);
  const b = await env.get(`${base}/frame`);
  assert.equal(a.raw.toString(), "frame-1");
  assert.equal(b.raw.toString(), "frame-1", "a second request inside 250 ms gets the same frame, not a new capture");
  assert.equal(captures, 1);
  clock += 300;
  assert.equal((await env.get(`${base}/frame`)).raw.toString(), "frame-2");
  assert.equal((await env.post(`${base}/frame`, { x: 1, y: 2 })).status, 405, "no input route: a tap is refused");
  assert.equal((await env.post(`${base}/input`, { x: 1 })).status, 404);
  assert.equal((await call({ port: env.port, ca: env.ca, method: "DELETE", path: base, token: env.token })).status, 200);
  assert.equal((await env.get(`${base}/frame`)).status, 404, "closed");
  const idle = await env.post("/api/v1/phone/devices/streams", { deviceId: "DEV-1", platform: "ios" });
  clock += STREAM_IDLE_MS + 1;
  assert.equal((await env.get(`/api/v1/phone/devices/streams/${String(idle.body.streamId)}/frame`)).status, 404, "an unwatched stream closes itself");
});

test("3056: a browser tab stream is view only and ends when the tab closes or moves to another owner", async (t) => {
  let owner = "owner-A";
  let open = true;
  let clock = 5_000_000;
  const routes = createPhoneRoutes({
    now: () => clock,
    newId: () => "aaaa1111-0000-0000-0000-000000000001",
    browser: {
      list: async () => (open ? [{ tabId: "tab-1", title: "Docs" }] : []),
      open: async (tabId) => (open && tabId === "tab-1" ? { ok: true, title: "Docs", ownerKey: owner } : { ok: false, message: "That browser tab is not open on your Mac." }),
      capture: async (_tabId, ownerKey) => {
        if (!open) return { ok: false, message: "This tab was closed, so the preview ended." };
        if (ownerKey !== owner) return { ok: false, message: "This tab moved to another task or window, so the preview ended." };
        return { ok: true, mimeType: "image/png", data: Buffer.from("tab-frame").toString("base64"), capturedAt: clock };
      },
    },
  });
  const env = await setUp(t, () => routes);
  assert.deepEqual((await env.get("/api/v1/phone/browser/tabs")).body.tabs, [{ tabId: "tab-1", title: "Docs" }]);
  assert.equal((await env.post("/api/v1/phone/browser/streams", { tabId: "nope" })).status, 404);
  const made = await env.post("/api/v1/phone/browser/streams", { tabId: "tab-1" });
  assert.equal(made.status, 201);
  const base = `/api/v1/phone/browser/streams/${String(made.body.streamId)}`;
  assert.equal((await env.get(`${base}/frame`)).raw.toString(), "tab-frame");
  assert.equal((await env.post(`${base}/input`, { x: 1 })).status, 404, "no input route");
  assert.equal((await env.get(`/api/v1/phone/devices/streams/${String(made.body.streamId)}/frame`)).status, 404, "a tab stream is not a device stream");
  clock += 400;
  owner = "owner-B";
  const moved = await env.get(`${base}/frame`);
  assert.equal(moved.status, 410);
  assert.match(String(moved.body.error), /moved to another task or window/u);
  assert.equal((await env.get(`${base}/frame`)).status, 404, "the ended stream is gone");
  const again = await env.post("/api/v1/phone/browser/streams", { tabId: "tab-1" });
  clock += 400;
  open = false;
  const closed = await env.get(`/api/v1/phone/browser/streams/${String(again.body.streamId)}/frame`);
  assert.equal(closed.status, 410);
  assert.match(String(closed.body.error), /closed/u);
});

async function makeProject(root: string) {
  const project = join(root, "proj");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(project, "README.md"), "# Title\n");
  await writeFile(join(project, ".env"), "TOKEN=super-secret\n");
  await writeFile(join(project, "data.csv"), 'name,score\n"Smith, J",3\nLee,4\n');
  await writeFile(join(project, "pic.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  await writeFile(join(project, "doc.pdf"), "%PDF-1.4\n");
  await writeFile(join(project, "clip.mp4"), "mp4bytes");
  await writeFile(join(project, "tone.wav"), wav());
  // A stored (uncompressed) zip with one entry, built by hand.
  const name = Buffer.from("inner.txt");
  const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([name.length, 0, 0, 0]), name]);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(0, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  await writeFile(join(project, "bundle.zip"), Buffer.concat([local, central, eocd]));
  await symlink(root, join(project, "escape"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "add", "src/a.ts", "README.md"], { cwd: project });
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"], { cwd: project });
  return project;
}

test("3218: the Workspace page is off by default, needs the switch and the scopes, and works through the listener", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-n1-ws-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = await makeProject(root);
  const gitEnv = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
  Object.assign(process.env, gitEnv);
  const ghCalls: string[][] = [];
  const workspace = createPhoneWorkspace({
    projects: () => [{ id: "p1", name: "Proj", path: project }],
    commentsPath: join(root, "comments.json"),
    now: Date.now,
    runGh: async (_cwd, args) => {
      ghCalls.push(args);
      if (args[1] === "list") return JSON.stringify([{ number: 7, title: "Fix", state: "OPEN", author: { login: "me" }, updatedAt: "2026-11-08", labels: [{ name: "bug" }], reviewDecision: "", isDraft: false }]);
      if (args[1] === "view") return JSON.stringify({ number: 7, title: "Fix", state: "OPEN", author: { login: "me" }, labels: [{ name: "bug" }], reviewRequests: [{ login: "you" }], statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }], files: [{ path: "a.ts", additions: 1, deletions: 0 }], comments: [{ author: { login: "x" }, body: "hi" }], reviews: [], body: "desc" });
      return "";
    },
    spawnShell: (cwd) => spawn("/bin/sh", ["-c", "cat"], { cwd, stdio: ["pipe", "pipe", "pipe"] }),
  });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", advanced: { workspace: workspace.handler }, advancedClosers: { closeAll: () => workspace.closeAll(), closeDevice: (id) => workspace.closeDevice(id) } }));
  assert.equal((await env.get("/api/v1/phone/ws/projects")).status, 403, "off by default, even for a device holding every scope");
  assert.equal(((await env.get("/api/v1/session")).body.access as Record<string, boolean>).workspace, false);
  await env.controller.setPhoneAccess(env.deviceId, { workspace: true, schedules: false, settings: false });
  assert.equal(((await env.get("/api/v1/session")).body.access as Record<string, boolean>).workspace, true);
  const files = await env.get("/api/v1/phone/ws/files?project=p1&path=");
  assert.equal(files.status, 200);
  const names = (files.body.entries as Array<{ name: string; secret?: boolean }>).map((entry) => entry.name);
  assert.ok(names.includes("src") && names.includes("README.md") && !names.includes(".git"));
  assert.equal((files.body.entries as Array<{ name: string; secret?: boolean }>).find((entry) => entry.name === ".env")?.secret, true);
  const preview = async (path: string) => (await env.get(`/api/v1/phone/ws/file?project=p1&path=${encodeURIComponent(path)}`)).body as Record<string, unknown> & { entries?: Array<{ name: string }>; rows?: string[][] };
  assert.equal((await preview("src/a.ts")).kind, "text");
  assert.equal((await preview("src/a.ts")).text, "export const a = 1;\n");
  assert.equal((await preview("README.md")).kind, "markdown");
  const secret = await preview(".env");
  assert.equal(secret.kind, "secret");
  assert.doesNotMatch(JSON.stringify(secret), /super-secret/u, "secret contents never leave the Mac");
  assert.equal((await env.get("/api/v1/phone/ws/raw?project=p1&path=.env")).status, 400, "raw refuses secret files");
  assert.deepEqual((await preview("data.csv")).rows, [["name", "score"], ["Smith, J", "3"], ["Lee", "4"]]);
  assert.equal((await preview("pic.png")).kind, "image");
  assert.equal((await preview("tone.wav")).kind, "audio");
  assert.equal((await preview("clip.mp4")).kind, "video");
  assert.equal((await preview("doc.pdf")).kind, "pdf");
  assert.deepEqual(((await preview("bundle.zip")).entries as Array<{ name: string }>).map((entry) => entry.name), ["inner.txt"]);
  const raw = await env.get("/api/v1/phone/ws/raw?project=p1&path=pic.png");
  assert.equal(raw.headers["content-type"], "image/png");
  assert.equal(raw.raw.length, 8);
  assert.equal((await env.get("/api/v1/phone/ws/file?project=p1&path=../outside")).status, 400);
  assert.equal((await env.get("/api/v1/phone/ws/files?project=p1&path=escape")).status, 400, "a symbolic link out of the project is refused");
  assert.equal((await env.get("/api/v1/phone/ws/files?project=other&path=")).status, 404);
  assert.equal((await env.get("/api/v1/phone/ws/file?project=p1&path=.git/config")).status, 400);

  // Review and git
  await writeFile(join(project, "src", "a.ts"), "export const a = 2;\n");
  await writeFile(join(project, "src", "new.ts"), "export const n = 1;\n");
  const review = (await env.get("/api/v1/phone/ws/review/diff?project=p1")).body as { files: Array<{ path: string; hunks: Array<{ lines: Array<{ type: string; words?: Array<{ t: string; s: string }> }> }> }> };
  const changed = review.files.find((file) => file.path === "src/a.ts")!;
  const added = changed.hunks[0]!.lines.find((line) => line.type === "add")!;
  assert.deepEqual(added.words?.filter((piece) => piece.t === "add").map((piece) => piece.s), ["2"], "only the changed word is marked");
  assert.ok(review.files.some((file) => file.path === "src/new.ts"), "an untracked file is reviewable");
  const envReview = review.files.find((file) => file.path === ".env") as { hunks: unknown[]; secret?: boolean } | undefined;
  assert.deepEqual([envReview?.secret, envReview?.hunks.length], [true, 0], "a secret file is named in the review but its diff is never sent");
  assert.doesNotMatch(JSON.stringify(review), /super-secret/u);
  const commented = await env.post("/api/v1/phone/ws/review/comments", { project: "p1", path: "src/a.ts", line: 1, side: "new", text: "Why 2?" });
  assert.equal(commented.status, 201);
  assert.equal(((await env.get("/api/v1/phone/ws/review/comments?project=p1&path=src%2Fa.ts")).body.comments as unknown[]).length, 1);
  assert.equal((await call({ port: env.port, ca: env.ca, method: "DELETE", path: `/api/v1/phone/ws/review/comments/${String((commented.body.comment as { id: string }).id)}?project=p1`, token: env.token })).status, 200);
  const status = (await env.get("/api/v1/phone/ws/git/status?project=p1")).body as { branch: string; entries: Array<{ path: string }> };
  assert.equal(status.branch, "main");
  assert.ok(status.entries.some((entry) => entry.path === "src/a.ts"));
  assert.equal((await env.post("/api/v1/phone/ws/git/commit", { project: "p1", paths: ["src/a.ts"], message: "change a" })).status, 400, "no confirm, no commit");
  const committed = await env.post("/api/v1/phone/ws/git/commit", { project: "p1", paths: ["src/a.ts"], message: "change a", confirm: true });
  assert.equal(committed.status, 200);
  assert.equal(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: project }).toString().trim(), "change a");
  assert.ok(execFileSync("git", ["status", "--porcelain"], { cwd: project }).toString().includes("src/new.ts"), "unticked files are left alone");
  execFileSync("git", ["branch", "side"], { cwd: project });
  assert.deepEqual(((await env.get("/api/v1/phone/ws/git/branches?project=p1")).body.branches as Array<{ name: string }>).map((entry) => entry.name).sort(), ["main", "side"]);
  assert.equal((await env.post("/api/v1/phone/ws/git/switch", { project: "p1", branch: "side" })).status, 400);
  assert.equal((await env.post("/api/v1/phone/ws/git/switch", { project: "p1", branch: "side", confirm: true })).status, 200);
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: project }).toString().trim(), "side");
  assert.equal((await env.post("/api/v1/phone/ws/git/switch", { project: "p1", branch: "nope; rm -rf /", confirm: true })).status, 400);

  // Pull requests through the Mac's gh
  assert.equal(((await env.get("/api/v1/phone/ws/pulls?project=p1")).body.pullRequests as Array<{ number: number }>)[0]?.number, 7);
  const detail = (await env.get("/api/v1/phone/ws/pulls/7?project=p1")).body as { reviewers: string[]; labels: string[]; checks: Array<{ conclusion: string }>; files: unknown[] };
  assert.deepEqual([detail.reviewers, detail.labels, detail.checks[0]?.conclusion], [["you"], ["bug"], "SUCCESS"]);
  assert.equal((await env.post("/api/v1/phone/ws/pulls/7/merge", { project: "p1" })).status, 400);
  assert.equal((await env.post("/api/v1/phone/ws/pulls/7/merge", { project: "p1", method: "squash", confirm: true })).status, 200);
  assert.deepEqual(ghCalls.at(-1), ["pr", "merge", "7", "--squash"]);
  assert.equal((await env.post("/api/v1/phone/ws/pulls/7/edit", { project: "p1", title: "New title" })).status, 200);
  assert.deepEqual(ghCalls.at(-1), ["pr", "edit", "7", "--title", "New title"]);

  // Terminal
  const opened = await env.post("/api/v1/phone/ws/terminals", { project: "p1" });
  assert.equal(opened.status, 201);
  const id = String(opened.body.terminalId);
  assert.equal((await env.post(`/api/v1/phone/ws/terminals/${id}/input`, { project: "p1", data: "hello terminal\n" })).status, 200);
  let text = "";
  for (let i = 0; i < 10 && !text.includes("hello terminal"); i++) text += String(((await env.get(`/api/v1/phone/ws/terminals/${id}/output?project=p1&after=0`)).body as { text?: string }).text ?? "");
  assert.match(text, /hello terminal/u);

  // Revoking the page ends access and shells at once
  await env.controller.setPhoneAccess(env.deviceId, { workspace: false, schedules: false, settings: false });
  assert.equal((await env.get("/api/v1/phone/ws/projects")).status, 403, "switching the page off cuts access at once");
  assert.equal(workspace.terminals.count(), 0, "and closes the shells");
  const view = await env.get("/api/v1/tasks");
  assert.equal(view.status, 200, "the ordinary phone page still works");
});

test("3218: a device without the file scope gets 403 even with the switch on", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-n1-ws2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = await makeProject(root);
  const workspace = createPhoneWorkspace({ projects: () => [{ id: "p1", name: "Proj", path: project }], commentsPath: join(root, "c.json"), now: Date.now });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", advanced: { workspace: workspace.handler } }), ["orchestration:read", "orchestration:operate"]);
  await env.controller.setPhoneAccess(env.deviceId, { workspace: true, schedules: true, settings: true });
  const denied = await env.get("/api/v1/phone/ws/projects");
  assert.equal(denied.status, 403);
  assert.match(String(denied.body.error), /filesystem:read/u);
});

test("3219: scheduled tasks need the switch and the operate scope, validate the schedule and relay to the window", async (t) => {
  const calls: Array<Record<string, unknown>> = [];
  const store: Array<Record<string, unknown>> = [{ automationId: "a1", title: "Nightly", prompt: "do it", cronExpr: "0 2 * * *", enabled: true, nextRunAt: 1, lastRunAt: null, lastError: null, model: null, lifecycleStatus: "active" }];
  const handler = createPhoneSchedulesHandler({
    projects: () => [{ id: "p1", name: "Proj", path: "/tmp/proj" }],
    models: () => [{ provider: "local", model: "m1", label: "m1 (Local)" }],
    request: async (request) => {
      calls.push(request as never);
      if (request.op === "schedules.list") return { ok: true, data: { schedules: store } };
      if (request.op === "schedules.create") {
        const item = { ...store[0], automationId: "a2", ...request.input };
        store.push(item);
        return { ok: true, data: { schedule: item } };
      }
      return { ok: true, data: { schedule: { ...store[0], ...request.input } } };
    },
  });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", advanced: { schedules: handler } }));
  assert.equal((await env.get("/api/v1/phone/schedules")).status, 403);
  await env.controller.setPhoneAccess(env.deviceId, { workspace: false, schedules: true, settings: false });
  const list = await env.get("/api/v1/phone/schedules");
  assert.equal(list.status, 200);
  assert.deepEqual((list.body.models as Array<{ label: string }>).map((m) => m.label), ["m1 (Local)"]);
  const key = (list.body.models as Array<{ key: string }>)[0]!.key;
  assert.equal((await env.post("/api/v1/phone/schedules", { project: "p1", title: "T", prompt: "P", cronExpr: "not a cron" })).status, 400);
  assert.equal((await env.post("/api/v1/phone/schedules", { project: "nope", title: "T", prompt: "P", cronExpr: "0 9 * * *" })).status, 404);
  assert.equal((await env.post("/api/v1/phone/schedules", { project: "p1", title: "T", prompt: "P", cronExpr: "0 9 * * *", model: '["x","y"]' })).status, 400, "an unknown model is refused");
  const created = await env.post("/api/v1/phone/schedules", { project: "p1", title: "Morning", prompt: "Summarise", cronExpr: "0 9 * * 1-5", model: key });
  assert.equal(created.status, 201);
  assert.deepEqual(calls.at(-1)?.input, { title: "Morning", prompt: "Summarise", cronExpr: "0 9 * * 1-5", model: { providerId: "local", modelId: "m1" } });
  const edited = await env.post("/api/v1/phone/schedules/a1", { project: "p1", title: "Renamed", enabled: false });
  assert.equal(edited.status, 200);
  assert.deepEqual(calls.at(-1)?.input, { title: "Renamed", enabled: false });
  assert.equal((await call({ port: env.port, ca: env.ca, method: "DELETE", path: "/api/v1/phone/schedules/a1?project=p1", token: env.token })).status, 200);
  assert.equal(calls.at(-1)?.op, "schedules.delete");
});

test("3220: settings change non-secret keys, honour administrator locks, hide secrets and list seven days of diagnostics", async (t) => {
  const settings: Record<string, unknown> = { offlineMode: false, themePreference: "system", providerAccountPolicy: "active", notificationPreferences: { dockBounce: false, levels: { taskFinished: "always" } }, gitWorkflow: { worktreeBranchPrefix: "orvlet/" }, anthropicApiKey: "sk-secret-value", shortcutBindings: { a: ["x"] } };
  const logDir = await mkdtemp(join(tmpdir(), "orvlet-n1-logs-"));
  t.after(() => rm(logDir, { recursive: true, force: true }));
  const today = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  await writeFile(join(logDir, `${today}.log`), "10:00 info [startup] Create the main window\n10:01 warn [startup] login shell env unavailable\n10:02 info other line\n");
  await writeFile(join(logDir, `${old}.log`), "09:00 info [startup] old line\n");
  const handler = createPhoneSettingsHandler({
    read: async () => structuredClone(settings),
    update: async (patch) => void Object.assign(settings, patch),
    lockedKeys: async () => ["offlineMode"],
    diagnostics: () => readStartupDiagnostics(logDir, Date.now()),
    clientStorageKeys: ["orvlet-remote-control-drafts"],
  });
  const env = await setUp(t, () => createPhoneRoutes({ now: Date.now, newId: () => "x", advanced: { settings: handler } }));
  assert.equal((await env.get("/api/v1/phone/settings")).status, 403);
  await env.controller.setPhoneAccess(env.deviceId, { workspace: false, schedules: false, settings: true });
  const read = await env.get("/api/v1/phone/settings");
  assert.equal(read.status, 200);
  assert.doesNotMatch(JSON.stringify(read.body), /sk-secret-value|anthropicApiKey/u, "secrets are never shown");
  const fields = read.body.fields as Array<{ key: string; locked: boolean; value: unknown }>;
  assert.equal(fields.find((f) => f.key === "offlineMode")?.locked, true);
  assert.equal((await env.post("/api/v1/phone/settings", { key: "offlineMode", value: true })).status, 403, "a locked setting stays locked");
  assert.equal(settings.offlineMode, false);
  assert.equal((await env.post("/api/v1/phone/settings", { key: "anthropicApiKey", value: "x" })).status, 404, "secret keys are not settable");
  assert.equal((await env.post("/api/v1/phone/settings", { key: "themePreference", value: "neon" })).status, 400);
  const changed = await env.post("/api/v1/phone/settings", { key: "themePreference", value: "orvlet-dark" });
  assert.deepEqual([changed.status, changed.body.value, settings.themePreference], [200, "orvlet-dark", "orvlet-dark"], "the value read back is the stored one");
  const nested = await env.post("/api/v1/phone/settings", { key: "notificationPreferences.dockBounce", value: true });
  assert.equal(nested.status, 200);
  assert.deepEqual(
    settings.notificationPreferences,
    {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "always" },
      dockBounce: true,
    },
    "a nested notification key keeps customized siblings and writes the complete normalized parent object",
  );
  assert.equal(notificationPreferencesPatchSchema.safeParse(settings.notificationPreferences).success, true);
  const nestedGit = await env.post("/api/v1/phone/settings", { key: "gitWorkflow.fetchBeforeCreatingWorktree", value: true });
  assert.equal(nestedGit.status, 200);
  assert.deepEqual(settings.gitWorkflow, { worktreeBranchPrefix: "orvlet/", fetchBeforeCreatingWorktree: true }, "a nested key keeps its siblings");
  const diagnostics = ((await env.get("/api/v1/phone/diagnostics")).body.diagnostics as Array<{ line: string; level: string }>);
  assert.deepEqual(diagnostics.map((d) => d.level), ["warn", "info"], "newest first, startup lines of the last seven days only");
  assert.ok(!diagnostics.some((d) => /old line|other line/u.test(d.line)));
});

test("pure helpers: word diff, unified diff pairing, csv, zip, secret names", () => {
  const pair = wordDiff("const total = price * 2;", "const total = price * 3;");
  assert.deepEqual(pair.before.filter((p) => p.t === "del").map((p) => p.s), ["2"]);
  assert.deepEqual(pair.after.filter((p) => p.t === "add").map((p) => p.s), ["3"]);
  const hunks = parseUnifiedDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-old value\n+new value\n");
  assert.equal(hunks[0]!.lines[1]!.words?.some((p) => p.t === "del" && p.s === "old"), true);
  assert.deepEqual(parseCsv('a,"b ""q"""\n1,2\n').rows, [["a", 'b "q"'], ["1", "2"]]);
  assert.equal(listZipEntries(Buffer.alloc(10)), null);
  for (const name of [".env", ".env.local", "id_rsa", "server.pem", "api_token.json", "credentials.json", ".npmrc"]) assert.equal(mayHoldSecrets(name), true, name);
  for (const name of ["index.ts", "README.md", "tokens.md", "notes.txt"]) assert.equal(mayHoldSecrets(name), false, name);
});
