// Run with: pnpm exec tsx --test tests/selected-text-ai-main-row-1409.test.ts
// Row 1409 (specs/selected-text-ai-actions-v153-row-1409.md): the real broker on a private Unix
// socket, Main's dispatch to one owning window and the exact generated Services shell script run
// under /bin/zsh with /usr/bin/nc, fed the way Automator's Run Shell Script feeds it (the selection
// on stdin followed by one newline). Its one output line is then given to the workflow's exact
// Run AppleScript action under osascript. `/usr/bin/open` is replaced by a recorder; nothing is
// launched and nothing is installed in ~/Library/Services.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { PlatformChannels } from "../packages/shared/src/channels.ts";
import type { SelectedTextAiActionRequest } from "../packages/shared/src/selected-text-ai-actions.ts";
import {
  createSelectedTextAiMain,
  ensurePrivateSocketDirectory,
  selectedTextAiSocketPath,
  type SelectedTextAiTargetWindow,
} from "../packages/desktop/src/main/selectedTextAiMain.ts";
import {
  buildSelectedTextAiServiceScript,
  SELECTED_TEXT_AI_SERVICE_APPLESCRIPT,
  SELECTED_TEXT_AI_SERVICE_REFUSED,
  SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE,
  SELECTED_TEXT_AI_SERVICE_UNAVAILABLE,
  SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE,
} from "../packages/desktop/src/main/selectedTextAiServices.ts";
import { shellQuote as shellQuoteForTest } from "../packages/desktop/src/main/desktopSendToOrvletServices.ts";
import type { FocusedSelectionReading } from "../packages/desktop/src/main/computerUse/computerUseFocusedSelection.ts";

const uid = process.getuid!();
const action = { id: randomUUID(), name: "Rewrite", prompt: "Rewrite the selected text clearly." };

/**
 * The requesting app as the Computer Use helper reads it: its focused element's selected range and
 * the digest of its selected text. Running the Service script selects `text` there first, as a
 * person does before choosing the Service.
 */
const focusedApp = { pid: 4242, appName: "TextEdit", element: "77", location: 10, text: "" };
const readings: Array<{ pid: number } | undefined> = [];
async function fakeReadFocusedSelection(target?: { pid: number; appName: string }): Promise<FocusedSelectionReading> {
  readings.push(target ? { pid: target.pid } : undefined);
  if (target && target.pid !== focusedApp.pid) return { kind: "unavailable", reason: "no_selection" };
  return {
    kind: "selection",
    pid: focusedApp.pid,
    appName: focusedApp.appName,
    element: focusedApp.element,
    location: focusedApp.location,
    length: focusedApp.text.length,
    sha256: createHash("sha256").update(focusedApp.text, "utf8").digest("hex"),
  };
}

interface FakeWindow extends SelectedTextAiTargetWindow {
  sent: Array<{ channel: string; payload: unknown }>;
  reveals: number;
  destroy(): void;
}

function fakeWindow(webContentsId = 7): FakeWindow {
  let destroyed = false;
  const goneListeners = new Set<() => void>();
  const window: FakeWindow = {
    webContentsId,
    sent: [],
    reveals: 0,
    isDestroyed: () => destroyed,
    send(channel, payload) {
      window.sent.push({ channel, payload });
    },
    reveal() {
      window.reveals += 1;
    },
    onGone(listener) {
      goneListeners.add(listener);
      return () => goneListeners.delete(listener);
    },
    destroy() {
      destroyed = true;
      for (const listener of goneListeners) listener();
    },
  };
  return window;
}

async function harness(options: {
  window?: FakeWindow | null;
  enabled?: boolean;
  backgroundAcceptance?: boolean;
  requestTimeoutMs?: number;
  hostOwners?: number[];
  /** null: no Computer Use helper (Replace can never be confirmed). */
  readFocusedSelection?: ((target?: { pid: number; appName: string }) => Promise<FocusedSelectionReading>) | null;
} = {}) {
  const userDataDir = join(tmpdir(), `orvlet-row1409-${randomUUID()}`);
  const window = options.window === undefined ? fakeWindow() : options.window;
  const owners = new Set(options.hostOwners ?? [window?.webContentsId ?? 7]);
  const main = createSelectedTextAiMain({
    platform: "darwin",
    tempDir: tmpdir(),
    userDataDir,
    homeDir: join(tmpdir(), "unused-home"),
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    uid,
    isPackaged: false,
    backgroundAcceptance: options.backgroundAcceptance ?? false,
    resolveTargetWindow: () => window,
    isHostOwner: (id) => owners.has(id),
    ...(options.readFocusedSelection === null ? {} : { readFocusedSelection: options.readFocusedSelection ?? fakeReadFocusedSelection }),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    logger: { info: () => undefined, warn: () => undefined },
  });
  await main.applySettings({ sendToOrvletServices: options.enabled ?? true, selectedTextAiActions: [action] });
  await main.start();
  return { main, window, socketPath: main.socketPath };
}

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
/** The review ended without a replacement: no output, so the Service ends silently. */
const NOTHING = { code: 0, stdout: "" };
/** Orvlet refused the request before any dialog showed it: the Service fails with an English error. */
const REFUSED = { code: 0, stdout: SELECTED_TEXT_AI_SERVICE_REFUSED };

async function serviceScript(socketPath: string, actionId = action.id, { openFails = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1409-script-"));
  const record = join(dir, "open-calls.txt");
  const recorder = join(dir, "open");
  await writeFile(
    recorder,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${shellQuoteForTest(record)}; done\n${openFails ? "exit 1\n" : ""}`,
  );
  await chmod(recorder, 0o755);
  const script = buildSelectedTextAiServiceScript({
    appBundlePath: "/Applications/Orvlet Test.app",
    socketPath,
    actionId,
  }).replaceAll("/usr/bin/open", recorder);
  const scriptPath = join(dir, "service.zsh");
  await writeFile(scriptPath, script);
  return {
    dir,
    /** Runs the script as Automator does: no arguments, the selection and one newline on stdin. */
    run(selection: string): Promise<{ code: number; stdout: string }> {
      focusedApp.text = selection;
      return new Promise((resolve, reject) => {
        const child = spawn("/bin/zsh", [scriptPath], { stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 });
        let stdout = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => (stdout += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
        child.stdin.end(`${selection}\n`, "utf8");
      });
    },
    openCalls: async () => (await readFile(record, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

/** Runs the workflow's exact Run AppleScript action on the shell's output line, as Automator does. */
async function appleScriptAction(shellOutput: string | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row1409-applescript-"));
  try {
    const actionPath = join(dir, "action.applescript");
    const wrapperPath = join(dir, "wrapper.applescript");
    await writeFile(actionPath, SELECTED_TEXT_AI_SERVICE_APPLESCRIPT);
    await writeFile(
      wrapperPath,
      `on run argv
\tif (count of argv) > 1 then
\t\tset actionInput to {item 2 of argv}
\telse
\t\tset actionInput to {}
\tend if
\ttry
\t\treturn "OK:" & (run script (POSIX file (item 1 of argv)) with parameters {actionInput, {}})
\ton error message number errorNumber
\t\treturn "ERR:" & errorNumber & ":" & message
\tend try
end run`,
    );
    return await new Promise((resolve, reject) => {
      execFile(
        "/usr/bin/osascript",
        [wrapperPath, actionPath, ...(shellOutput === null ? [] : [shellOutput])],
        { encoding: "utf8", timeout: 30_000 },
        (error, stdout) => (error ? reject(error) : resolve(stdout.replace(/\n$/u, ""))),
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForRequest(window: FakeWindow, index = 0): Promise<SelectedTextAiActionRequest> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const requests = window.sent.filter((message) => message.channel === PlatformChannels.SelectedTextAiActionRequested);
    if (requests[index]) return requests[index]!.payload as SelectedTextAiActionRequest;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The request never reached the window");
}

function rawFrame(socketPath: string, frame: string, { halfClose = false } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    let reply = "";
    socket.on("data", (chunk) => (reply += chunk.toString("utf8")));
    socket.on("end", () => {
      resolve(reply);
      socket.end();
    });
    socket.on("error", reject);
    if (halfClose) socket.end(frame);
    else socket.write(frame);
  });
}

test("the socket path is per profile, private and below the Unix socket limit", async () => {
  const a = selectedTextAiSocketPath("/var/folders/p8/abcdefghijklmnopqrstuvwxyz0000gn/T", "/Users/me/Library/Application Support/Orvlet", 501);
  const b = selectedTextAiSocketPath("/var/folders/p8/abcdefghijklmnopqrstuvwxyz0000gn/T", "/Users/me/Library/Application Support/Orvlet Preview", 501);
  assert.notEqual(a, b);
  assert.equal(dirname(a), dirname(b));
  assert.match(a, /\/orvlet-selected-text-501\/[0-9a-f]{16}\.sock$/u);
  assert.ok(Buffer.byteLength(a) <= 103);
  const parent = await mkdtemp(join(tmpdir(), "orvlet-row1409-dir-"));
  try {
    const privateDir = join(parent, "private");
    await ensurePrivateSocketDirectory(privateDir, uid);
    assert.equal((await stat(privateDir)).mode & 0o777, 0o700);
    const shared = join(parent, "shared");
    await ensurePrivateSocketDirectory(shared, uid);
    await chmod(shared, 0o755);
    await assert.rejects(ensurePrivateSocketDirectory(shared, uid), /not private/u);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a reviewed and confirmed result is the Service output, once, with Unicode and newlines intact", async () => {
  const { main, window, socketPath } = await harness();
  const script = await serviceScript(socketPath);
  try {
    const running = script.run("Hello\nworld ✓ 世界");
    const request = await waitForRequest(window!);
    assert.equal(request.selectedText, "Hello\nworld ✓ 世界");
    assert.deepEqual(request.action, action);
    assert.equal(window!.reveals, 1, "the window comes to the front for the review");
    assert.equal(main.complete({ requestId: request.requestId, result: "forged" }, 99), false, "another window cannot answer");
    assert.equal(main.complete({ requestId: request.requestId, result: "Bonjour\nmonde ✓ 世界" }, 7), true);
    assert.equal(main.complete({ requestId: request.requestId, result: "late" }, 7), false, "a second answer is ignored");
    const result = await running;
    assert.deepEqual(result, { code: 0, stdout: base64("Bonjour\nmonde ✓ 世界") });
    assert.deepEqual(await script.openCalls(), [], "a running Orvlet is not launched again");
    assert.equal(window!.sent.filter((m) => m.channel === PlatformChannels.SelectedTextAiActionRequested).length, 1);
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("Don't replace and an action changed during review end silently; a disabled feature is refused; the selection is unchanged", async () => {
  const { main, window, socketPath } = await harness();
  const script = await serviceScript(socketPath);
  try {
    const declined = script.run("Keep me");
    const first = await waitForRequest(window!, 0);
    main.complete({ requestId: first.requestId, result: null }, 7);
    assert.deepEqual(await declined, NOTHING);

    const stale = script.run("Keep me too");
    const second = await waitForRequest(window!, 1);
    await main.applySettings({ sendToOrvletServices: true, selectedTextAiActions: [{ ...action, prompt: "Changed prompt." }] });
    assert.equal(main.complete({ requestId: second.requestId, result: "stale output" }, 7), false);
    assert.deepEqual(await stale, NOTHING);

    await main.applySettings({ sendToOrvletServices: false, selectedTextAiActions: [action] });
    assert.deepEqual(await script.run("Off"), REFUSED);
    assert.equal(window!.sent.filter((m) => m.channel === PlatformChannels.SelectedTextAiActionRequested).length, 2);
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("an empty selection never reaches Orvlet, and an unknown action is refused", async () => {
  const { main, window, socketPath } = await harness();
  const empty = await serviceScript(socketPath);
  const unknown = await serviceScript(socketPath, randomUUID());
  try {
    assert.deepEqual(await empty.run(""), NOTHING);
    assert.deepEqual(await empty.openCalls(), []);
    assert.deepEqual(await unknown.run("Some text"), REFUSED);
    assert.equal(window!.sent.length, 0);
  } finally {
    await main.dispose();
    await rm(empty.dir, { recursive: true, force: true });
    await rm(unknown.dir, { recursive: true, force: true });
  }
});

test("Main's deadline and a closed window cancel the review and return nothing", async () => {
  const timed = await harness({ requestTimeoutMs: 300 });
  const script = await serviceScript(timed.socketPath);
  try {
    const running = script.run("Slow");
    const request = await waitForRequest(timed.window!);
    assert.deepEqual(await running, NOTHING);
    assert.ok(
      timed.window!.sent.some(
        (m) => m.channel === PlatformChannels.SelectedTextAiActionCancelled && m.payload === request.requestId,
      ),
      "the renderer is told to close the review",
    );
    assert.equal(timed.main.complete({ requestId: request.requestId, result: "too late" }, 7), false);
  } finally {
    await timed.main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }

  const closing = await harness();
  const closingScript = await serviceScript(closing.socketPath);
  try {
    const running = closingScript.run("Window closes");
    await waitForRequest(closing.window!);
    closing.window!.destroy();
    assert.deepEqual(await running, NOTHING);
  } finally {
    await closing.main.dispose();
    await rm(closingScript.dir, { recursive: true, force: true });
  }
});

test("without a main window, or in background acceptance mode, nothing is shown in front", async () => {
  const none = await harness({ window: null });
  const script = await serviceScript(none.socketPath);
  try {
    assert.deepEqual(await script.run("No window"), REFUSED);
  } finally {
    await none.main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
  const hidden = await harness({ backgroundAcceptance: true });
  const hiddenScript = await serviceScript(hidden.socketPath);
  try {
    const running = hiddenScript.run("Hidden");
    const request = await waitForRequest(hidden.window!);
    assert.equal(hidden.window!.reveals, 0);
    hidden.main.complete({ requestId: request.requestId, result: "Shown later" }, 7);
    assert.deepEqual(await running, { code: 0, stdout: base64("Shown later") });
  } finally {
    await hidden.main.dispose();
    await rm(hiddenScript.dir, { recursive: true, force: true });
  }
});

test("when Orvlet is not running the Service starts it once and delivers the request once", async () => {
  const userDataDir = join(tmpdir(), `orvlet-row1409-${randomUUID()}`);
  const window = fakeWindow();
  const main = createSelectedTextAiMain({
    platform: "darwin",
    tempDir: tmpdir(),
    userDataDir,
    homeDir: join(tmpdir(), "unused-home"),
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    uid,
    isPackaged: false,
    backgroundAcceptance: false,
    resolveTargetWindow: () => window,
    isHostOwner: (id) => id === 7,
    readFocusedSelection: fakeReadFocusedSelection,
    logger: { info: () => undefined, warn: () => undefined },
  });
  await main.applySettings({ sendToOrvletServices: true, selectedTextAiActions: [action] });
  const script = await serviceScript(main.socketPath);
  try {
    const running = script.run("Cold start");
    // The socket appears only after the script has failed to connect and "launched" Orvlet.
    for (let attempt = 0; attempt < 100 && (await script.openCalls()).length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(await script.openCalls(), ["-a", "/Applications/Orvlet Test.app"]);
    await main.start();
    const request = await waitForRequest(window);
    main.complete({ requestId: request.requestId, result: "Warm now" }, 7);
    assert.deepEqual(await running, { code: 0, stdout: base64("Warm now") });
    assert.equal(window.sent.filter((m) => m.channel === PlatformChannels.SelectedTextAiActionRequested).length, 1);
    assert.deepEqual(await script.openCalls(), ["-a", "/Applications/Orvlet Test.app"], "launched once");
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("the selection arrives exactly from stdin and the result line is exact, whatever its newlines and Unicode form", async () => {
  const { main, window, socketPath } = await harness();
  const script = await serviceScript(socketPath);
  // Precomposed (NFC) and decomposed (NFD) text, CRLF, a blank line and trailing newlines: the
  // shell removes only the one newline Automator appends and changes nothing else.
  const selections = ["caf\u00e9 \u2713\r\n\n\u4e16\u754c \u{1f642}\n", "cafe\u0301\n\n", " leading and trailing spaces "];
  const results = ["Ligne 1\r\nLigne 2 \u00e9\n\n", "x"];
  try {
    for (const [index, selection] of selections.entries()) {
      const running = script.run(selection);
      const request = await waitForRequest(window!, index);
      assert.equal(request.selectedText, selection, `selection ${index} reaches Orvlet unchanged`);
      const result = results[index] ?? selection;
      main.complete({ requestId: request.requestId, result }, 7);
      const outcome = await running;
      assert.deepEqual(outcome, { code: 0, stdout: base64(result) });
      assert.equal(Buffer.from(outcome.stdout, "base64").toString("utf8"), result);
    }
    const scriptText = buildSelectedTextAiServiceScript({ appBundlePath: "/Applications/Orvlet.app", socketPath, actionId: action.id });
    assert.doesNotMatch(scriptText, /\$1|\$@|\$\*/u, "the script never reads the selection from its arguments");
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("when Orvlet cannot be started the Service says so in English, and nothing is replaced", async () => {
  const socketPath = selectedTextAiSocketPath(tmpdir(), join(tmpdir(), `orvlet-row1409-absent-${randomUUID()}`), uid);
  const script = await serviceScript(socketPath, action.id, { openFails: true });
  try {
    assert.deepEqual(await script.run("Nobody is listening"), { code: 0, stdout: SELECTED_TEXT_AI_SERVICE_UNAVAILABLE });
    assert.deepEqual(await script.openCalls(), ["-a", "/Applications/Orvlet Test.app"], "it tried to start Orvlet once");
  } finally {
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("the workflow's Run AppleScript action returns the exact result, cancels silently or fails in English", { skip: process.platform !== "darwin" }, async () => {
  const result = "out caf\u00e9\nline2\r\nend \u{1f642}\n\n";
  assert.equal(await appleScriptAction(base64(result)), `OK:${result}`, "the decoded result is returned exactly");
  assert.equal(await appleScriptAction(""), "ERR:-128:User canceled.", "no output: the Service is cancelled silently");
  assert.equal(await appleScriptAction(null), "ERR:-128:User canceled.", "no input item: cancelled silently");
  assert.equal(await appleScriptAction("%%%"), "ERR:-128:User canceled.", "malformed data is never returned");
  assert.equal(
    await appleScriptAction(SELECTED_TEXT_AI_SERVICE_UNAVAILABLE),
    `ERR:1:${SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE}`,
    "Orvlet unreachable: an English error macOS shows for the Service",
  );
  assert.equal(
    await appleScriptAction(SELECTED_TEXT_AI_SERVICE_REFUSED),
    `ERR:2:${SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE}`,
    "Orvlet refused the request: an English error macOS shows for the Service",
  );
});

test("the reply says whether a review dialog showed the request", async () => {
  const frame = () => `ORVLET_SELECTION_AI_V1 ${randomUUID()} ${action.id} ${base64("Reply kinds")}\n`;
  focusedApp.text = "Reply kinds";
  const shown = await harness();
  try {
    const declined = rawFrame(shown.socketPath, frame());
    const request = await waitForRequest(shown.window!);
    shown.main.complete({ requestId: request.requestId, result: null }, 7);
    assert.equal(await declined, "ORVLET_SELECTION_AI_NONE\n", "shown, then Don't replace");
    const replaced = rawFrame(shown.socketPath, frame());
    const second = await waitForRequest(shown.window!, 1);
    shown.main.complete({ requestId: second.requestId, result: "Done" }, 7);
    assert.equal(await replaced, `ORVLET_SELECTION_AI_OK ${base64("Done")}\n`);
  } finally {
    await shown.main.dispose();
  }
  const timed = await harness({ requestTimeoutMs: 300 });
  try {
    assert.equal(await rawFrame(timed.socketPath, frame()), "ORVLET_SELECTION_AI_NONE\n", "shown, then Main's deadline");
  } finally {
    await timed.main.dispose();
  }
  const windowless = await harness({ window: null });
  try {
    assert.equal(await rawFrame(windowless.socketPath, frame()), "ORVLET_SELECTION_AI_ERROR\n", "no window could show it");
  } finally {
    await windowless.main.dispose();
  }
});

test("malformed, oversized and wrong-version frames are refused before any window sees them", async () => {
  const { main, window, socketPath } = await harness();
  try {
    const requestId = randomUUID();
    const goodSelection = Buffer.from("x").toString("base64");
    assert.equal(await rawFrame(socketPath, `ORVLET_SELECTION_AI_V2 ${requestId} ${action.id} ${goodSelection}\n`), "ORVLET_SELECTION_AI_ERROR\n");
    assert.equal(await rawFrame(socketPath, `ORVLET_SELECTION_AI_V1 not-a-uuid ${action.id} ${goodSelection}\n`), "ORVLET_SELECTION_AI_ERROR\n");
    assert.equal(await rawFrame(socketPath, `ORVLET_SELECTION_AI_V1 ${requestId} ${action.id} %%%\n`), "ORVLET_SELECTION_AI_ERROR\n");
    assert.equal(
      await rawFrame(socketPath, `ORVLET_SELECTION_AI_V1 ${requestId} ${action.id} ${Buffer.from([0xff, 0xfe]).toString("base64")}\n`),
      "ORVLET_SELECTION_AI_ERROR\n",
      "invalid UTF-8",
    );
    assert.equal(
      await rawFrame(socketPath, `ORVLET_SELECTION_AI_V1 ${requestId} ${action.id} ${Buffer.alloc(1024 * 1024 + 1, 97).toString("base64")}\n`),
      "ORVLET_SELECTION_AI_ERROR\n",
      "over the 1 MiB selection bound",
    );
    assert.equal(
      await rawFrame(socketPath, `ORVLET_SELECTION_AI_V1 ${requestId} ${action.id} ${goodSelection}`, { halfClose: true }),
      "ORVLET_SELECTION_AI_ERROR\n",
      "a client that stops writing before the end of the line",
    );
    assert.equal(window!.sent.length, 0);
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
  } finally {
    await main.dispose();
  }
});

const outcomes = (window: FakeWindow) =>
  window.sent.filter((message) => message.channel === PlatformChannels.SelectedTextAiActionReplaceOutcome).map((message) => message.payload);

test("Replace reaches the Service only while the witnessed selection is still the focused one", async () => {
  const { main, window, socketPath } = await harness();
  const script = await serviceScript(socketPath);
  try {
    readings.length = 0;
    const kept = script.run("Keep me selected");
    const first = await waitForRequest(window!, 0);
    assert.deepEqual(first.replaceTarget, { available: true, appName: "TextEdit" }, "the witness matches the delivered selection");
    assert.deepEqual(readings, [undefined], "the witness is read from the app in front, before Orvlet comes forward");
    main.complete({ requestId: first.requestId, result: "Replaced" }, 7);
    assert.deepEqual(await kept, { code: 0, stdout: base64("Replaced") });
    assert.deepEqual(readings.at(-1), { pid: 4242 }, "Replace re-reads the same app");
    assert.deepEqual(outcomes(window!).at(-1), { requestId: first.requestId, replaced: true, appName: "TextEdit" });

    // The person moves the selection while the review is open: nothing is replaced.
    const moved = script.run("The original selection");
    const second = await waitForRequest(window!, 1);
    focusedApp.location += 40;
    main.complete({ requestId: second.requestId, result: "Must not land" }, 7);
    assert.deepEqual(await moved, NOTHING);
    assert.deepEqual(outcomes(window!).at(-1), {
      requestId: second.requestId,
      replaced: false,
      reason: "selection_changed",
      appName: "TextEdit",
    });

    // Same range, different text (edited in place), or a different element: nothing is replaced.
    for (const change of [() => (focusedApp.text = "Edited in place"), () => (focusedApp.element = "78")]) {
      const index = window!.sent.filter((message) => message.channel === PlatformChannels.SelectedTextAiActionRequested).length;
      const running = script.run("Another selection");
      const request = await waitForRequest(window!, index);
      change();
      main.complete({ requestId: request.requestId, result: "Must not land" }, 7);
      assert.deepEqual(await running, NOTHING);
      assert.equal((outcomes(window!).at(-1) as { reason?: string }).reason, "selection_changed");
      focusedApp.element = "77";
    }
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});

test("without a helper, an older helper or a mismatched selection, Replace is not offered and never reaches the Service", async () => {
  for (const [label, reader, expected] of [
    ["no Computer Use helper", null, { available: false, reason: "helper_unavailable" }],
    [
      "an older helper without focusedSelection",
      async (): Promise<FocusedSelectionReading> => ({ kind: "unavailable", reason: "helper_unavailable", appName: "TextEdit" }),
      { available: false, reason: "helper_unavailable", appName: "TextEdit" },
    ],
    [
      "a focused selection that is not the delivered text",
      async (): Promise<FocusedSelectionReading> => ({ ...(await fakeReadFocusedSelection()), sha256: "0".repeat(64) } as FocusedSelectionReading),
      { available: false, reason: "selection_mismatch", appName: "TextEdit" },
    ],
    [
      "a helper that fails",
      async (): Promise<FocusedSelectionReading> => {
        throw new Error("helper crashed");
      },
      { available: false, reason: "helper_unavailable" },
    ],
  ] as const) {
    const { main, window, socketPath } = await harness({ readFocusedSelection: reader as never });
    const script = await serviceScript(socketPath);
    try {
      const running = script.run("Selected text");
      const request = await waitForRequest(window!);
      assert.deepEqual(request.replaceTarget, expected, label);
      // A renderer that sends a result anyway still replaces nothing.
      main.complete({ requestId: request.requestId, result: "Must not land" }, 7);
      assert.deepEqual(await running, NOTHING, label);
      assert.equal((outcomes(window!).at(-1) as { reason?: string }).reason, "cannot_confirm", label);
    } finally {
      await main.dispose();
      await rm(script.dir, { recursive: true, force: true });
    }
  }
});

test("a Replace for an action changed during review is reported as not replaced", async () => {
  const { main, window, socketPath } = await harness();
  const script = await serviceScript(socketPath);
  try {
    const running = script.run("Selected text");
    const request = await waitForRequest(window!);
    await main.applySettings({ sendToOrvletServices: true, selectedTextAiActions: [{ ...action, prompt: "Changed." }] });
    main.complete({ requestId: request.requestId, result: "Must not land" }, 7);
    assert.deepEqual(await running, NOTHING);
    assert.deepEqual(outcomes(window!).at(-1), { requestId: request.requestId, replaced: false, reason: "no_longer_current" });
  } finally {
    await main.dispose();
    await rm(script.dir, { recursive: true, force: true });
  }
});
