// Row 1409 macOS Services acceptance from another app (specs/selected-text-ai-actions-v153-row-1409.md).
//
// Orvlet's Main module (createSelectedTextAiMain, packaged mode) installs two saved actions as
// Services workflows in the real ~/Library/Services and serves its private socket; macOS (pbs, the
// Automator Services runner, the workflow's Run Shell Script and Run AppleScript actions) carries
// TextEdit's selection to it; the renderer's SelectedTextAiActionSession (the state machine behind
// the review dialog) composes the saved prompt, "generates" with a scripted stand-in for the
// workspace model and presses Replace selection, Don't replace or Cancel; macOS returns the result
// into TextEdit. The Services menu item is chosen in TextEdit's own menu through the Accessibility
// API (tests/fixtures/selected-text-ai-textedit-ax.py); this needs the Accessibility permission
// already granted to the process that runs it, and never asks for it.
//
// Main confirms the selection before a Replace with the real Computer Use helper built from source
// (packages/desktop/resources/computer-use/orvlet-computer-use, `pnpm --filter @orvlet/desktop
// prepare:computer-use`), which reads TextEdit's focused selection through Accessibility.
//
// Not covered: Electron IPC/preload, the React dialog and a real model; the packaged app is never
// started (the workflows point at an absent probe bundle). The run removes everything it installed
// and quits TextEdit only if it started it.
// Run (macOS, deliberately; it changes ~/Library/Services for about a minute):
//   ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/selected-text-ai-services-textedit.mts
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PlatformChannels } from "../../packages/shared/src/channels.ts";
import {
  buildSelectedTextAiActionPrompt,
  selectedTextAiActionCompletionSchema,
  selectedTextAiActionRequestSchema,
  validateSelectedTextAiActionResult,
  type SelectedTextAiAction,
  type SelectedTextAiActionRequest,
} from "../../packages/shared/src/selected-text-ai-actions.ts";
import {
  createSelectedTextAiMain,
  type SelectedTextAiTargetWindow,
} from "../../packages/desktop/src/main/selectedTextAiMain.ts";
import { SelectedTextAiActionSession } from "../../packages/ui/src/root/selectedTextAiActionSession.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { readFocusedSelectionWith } from "../../packages/desktop/src/main/computerUse/computerUseFocusedSelection.ts";
import {
  SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE,
  SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE,
} from "../../packages/desktop/src/main/selectedTextAiServices.ts";

const OUT = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(OUT, "ORVLET_FIXTURE_OUTPUT is required");
assert.equal(process.platform, "darwin", "macOS Services exist only on macOS");
const AX_HELPER = new URL("./selected-text-ai-textedit-ax.py", import.meta.url).pathname;
const PBS = "/System/Library/CoreServices/pbs";
await mkdir(OUT, { recursive: true });

const log: string[] = [];
const note = (line: string) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  log.push(stamped);
  console.log(stamped);
};
const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ name, ok, ...(detail ? { detail } : {}) });
  note(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (file: string, args: string[], timeoutMs = 60_000) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    );
  });

// ── Environment matching Main's inputs on this Mac ───────────────────────────────────────────────
const uid = process.getuid!();
const home = homedir();
const tempDir = execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
const userDataDir = join(OUT, "profile");
await mkdir(userDataDir, { recursive: true });
// A bundle path that does not exist: `open -a` can never start a real app from this run.
const probeBundle = join(OUT, "OrvletRow1409Probe.app");
const execPath = join(probeBundle, "Contents", "MacOS", "Orvlet");
const servicesDir = join(home, "Library", "Services");
const tag = randomUUID().slice(0, 8);
const actionUpper: SelectedTextAiAction = {
  id: randomUUID(),
  name: `Row 1409 Upper ${tag}`,
  prompt: "Rewrite the selected text in upper case. Return only the rewritten text.",
};
const actionFormal: SelectedTextAiAction = {
  id: randomUUID(),
  name: `Row 1409 Formal ${tag}`,
  prompt: "Rewrite the selected text as one formal sentence followed by the line 'Second line kept.'",
};
const actions = [actionUpper, actionFormal];
const title = (action: SelectedTextAiAction) => `Orvlet: ${action.name}`;
const servicesBefore = (await readdir(servicesDir).catch(() => [])).sort();
note(`tempDir=${tempDir} userDataDir=${userDataDir} execPath=${execPath} tag=${tag}`);

// ── The renderer side: the real review-session state machine with a scripted model ──────────────
const WEB_CONTENTS_ID = 41;
type Decision = "replace" | "decline" | "fail" | "cancel";
let decision: Decision = "replace";
const generations: Array<{ requestId: string; actionId: string; prompt: string; selectedText: string; result?: string }> = [];
const completions: Array<{ requestId: string; replaced: boolean; acceptedByMain: boolean }> = [];
const phases: string[] = [];
const notices: string[] = [];
let reveals = 0;
let mainRef: ReturnType<typeof createSelectedTextAiMain> | null = null;

const scriptedModel = (action: SelectedTextAiAction, selectedText: string): string =>
  action.id === actionUpper.id
    ? selectedText.toUpperCase()
    : `Formal: ${selectedText.replace(/\s+/gu, " ").trim()} ✓\r\nSecond line kept.\n\n`;

// While a request is in flight the Service's shell is alive; its process arguments are visible to
// `ps`. Record whether any process argument carries the selected text.
const argvLeaks: Array<{ selection: string; process: string }> = [];
const argvSnapshots: Array<{ selection: string; serviceShells: string[] }> = [];
function observeProcessArguments(selection: string) {
  const listing = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", timeout: 10_000 }).stdout;
  const firstLine = selection.split("\n")[0]!;
  const serviceShells = listing.split("\n").filter((line) => line.includes("ORVLET_SELECTION_AI_V1") || line.includes("orvlet-selected-text-"));
  argvSnapshots.push({ selection: firstLine, serviceShells: serviceShells.map((line) => line.slice(0, 160)) });
  for (const line of listing.split("\n")) {
    if (line.includes(firstLine) && !line.includes("selected-text-ai-services-textedit")) argvLeaks.push({ selection: firstLine, process: line.slice(0, 300) });
  }
}

const session = new SelectedTextAiActionSession({
  complete: (completion) => {
    // ipcMain validates the renderer's payload with the shared schema before Main sees it.
    const parsed = selectedTextAiActionCompletionSchema.parse(completion);
    const accepted = mainRef?.complete(parsed, WEB_CONTENTS_ID) ?? false;
    completions.push({ requestId: parsed.requestId, replaced: parsed.result !== null, acceptedByMain: accepted });
  },
  generate: async (request, signal) => {
    const prompt = buildSelectedTextAiActionPrompt(request.action, request.selectedText);
    const record: (typeof generations)[number] = {
      requestId: request.requestId,
      actionId: request.action.id,
      prompt,
      selectedText: request.selectedText,
    };
    generations.push(record);
    observeProcessArguments(request.selectedText);
    await sleep(decision === "cancel" ? 1500 : 150);
    signal.throwIfAborted();
    if (decision === "fail") throw new Error("Scripted provider failure.");
    record.result = validateSelectedTextAiActionResult(scriptedModel(request.action, request.selectedText));
    return record.result;
  },
  isEnabled: () => true,
  isReady: () => true,
  notify: (message) => notices.push(message),
  onChange: (view) => {
    phases.push(view ? view.phase : "closed");
    if (view?.phase === "generating" && decision === "cancel") {
      const requestId = view.request.requestId;
      // The person clicks Cancel while the model is still working.
      setTimeout(() => session.decline(requestId), 300);
    }
    if (view?.phase === "review") {
      const requestId = view.request.requestId;
      // The person reads the result, then clicks one of the two buttons.
      setTimeout(() => (decision === "replace" ? session.replace(requestId) : session.decline(requestId)), 400);
    }
  },
});

const target: SelectedTextAiTargetWindow = {
  webContentsId: WEB_CONTENTS_ID,
  isDestroyed: () => false,
  send: (channel, payload) => {
    // The preload validates every request with the shared schema before the renderer sees it.
    if (channel === PlatformChannels.SelectedTextAiActionRequested) {
      session.receive(selectedTextAiActionRequestSchema.parse(payload) as SelectedTextAiActionRequest);
    } else if (channel === PlatformChannels.SelectedTextAiActionCancelled) {
      session.cancelledByMain(String(payload));
    }
  },
  reveal: () => {
    reveals += 1;
  },
  onGone: () => () => undefined,
};

// ── Main (packaged mode, so it installs and removes the real Services workflows) ─────────────────
const computerUseHelper = createComputerUseHelperClient({
  executablePath: new URL("../../packages/desktop/resources/computer-use/orvlet-computer-use", import.meta.url).pathname,
  logger: { info: () => undefined, warn: (message) => note(`[computer-use:warn] ${message}`) },
});
let refreshCalls = 0;
// False simulates Orvlet running with no main window that could show the review dialog.
let windowAvailable = true;
const main = createSelectedTextAiMain({
  platform: "darwin",
  tempDir,
  userDataDir,
  homeDir: home,
  execPath,
  uid,
  isPackaged: true,
  backgroundAcceptance: false,
  resolveTargetWindow: () => (windowAvailable ? target : null),
  isHostOwner: (id) => id === WEB_CONTENTS_ID,
  readFocusedSelection: (selectionTarget) =>
    readFocusedSelectionWith(computerUseHelper, { isOrvlet: (app) => app.pid === process.pid }, selectionTarget),
  refreshServicesIndex: () => {
    refreshCalls += 1;
    spawnSync(PBS, ["-update"], { timeout: 30_000 });
  },
  logger: {
    info: (message) => note(`[main] ${message}`),
    warn: (message) => note(`[main:warn] ${message}`),
  },
});
mainRef = main;

const workflowFolder = (action: SelectedTextAiAction) => join(servicesDir, `Orvlet AI Action ${action.id}.workflow`);
async function pbsTitles(): Promise<string> {
  return (await run(PBS, ["-dump"], 30_000)).stdout;
}
async function waitForPbs(present: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const dump = await pbsTitles();
    const all = actions.every((action) => dump.includes(title(action)) === present);
    if (all) return true;
    if (attempt % 5 === 4) spawnSync(PBS, ["-update"], { timeout: 30_000 });
    await sleep(500);
  }
  return false;
}

const results: Record<string, unknown> = {};
let textEditPid: number | null = null;
let textEditLaunchedHere = false;
const docName = `row1409-textedit-${tag}.txt`;
const docPath = join(OUT, docName);

async function axTextEdit(...args: string[]) {
  const result = await run("/usr/bin/python3", ["-I", AX_HELPER, ...args], 60_000);
  try {
    return JSON.parse(result.stdout.trim().split("\n").pop() ?? "{}");
  } catch {
    return { ok: false, error: `helper exited ${result.code}`, stderr: result.stderr.slice(0, 2000) };
  }
}
async function waitForCompletions(count: number, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (completions.length < count && Date.now() < deadline) await sleep(100);
  return completions.length >= count;
}

const snapshot = () => ({ generations: generations.length, completions: completions.length });

try {
  // 1. Install: Main writes one text-returning Service per saved action and refreshes the index.
  await main.start();
  const socketInfo = await stat(main.socketPath);
  const socketDirInfo = await lstat(join(main.socketPath, ".."));
  check("socket is private", (socketInfo.mode & 0o777) === 0o600 && (socketDirInfo.mode & 0o777) === 0o700,
    `${main.socketPath} socket=${(socketInfo.mode & 0o777).toString(8)} dir=${(socketDirInfo.mode & 0o777).toString(8)}`);
  await main.applySettings({ sendToOrvletServices: true, selectedTextAiActions: actions });
  for (const action of actions) {
    const info = await readFile(join(workflowFolder(action), "Contents", "Info.plist"), "utf8");
    check(`workflow installed for ${action.name}`, info.includes(`<string>${title(action)}</string>`) && info.includes("NSReturnTypes"));
  }
  check("Services index refreshed after install", refreshCalls >= 1, `refreshCalls=${refreshCalls}`);
  {
    const installed = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(workflowFolder(actionUpper), "Contents", "document.wflow")], { encoding: "utf8" }));
    const installedWorkflow = {
      actions: installed.actions.map((entry: any) => entry.action.ActionName) as string[],
      inputMethod: installed.actions[0].action.ActionParameters.inputMethod as number,
      metaData: installed.workflowMetaData,
    };
    results.installedWorkflow = installedWorkflow;
    check("installed workflow: Run Shell Script on stdin, then Run AppleScript",
      JSON.stringify(installedWorkflow.actions) === JSON.stringify(["Run Shell Script", "Run AppleScript"]) && installedWorkflow.inputMethod === 0,
      JSON.stringify(installedWorkflow));
  }
  check("pbs lists both Orvlet actions", await waitForPbs(true));
  const dump = await pbsTitles();
  const entry = dump.slice(Math.max(0, dump.indexOf(`Orvlet AI Action ${actionFormal.id}`) - 200), dump.indexOf(`Orvlet AI Action ${actionFormal.id}`) + 900);
  results.pbsEntry = entry;
  check("pbs entry declares text send and return types", /NSReturnTypes[\s\S]*public\.utf8-plain-text/u.test(entry) && /NSSendTypes[\s\S]*public\.utf8-plain-text/u.test(entry));

  // 2. TextEdit (another app): each scenario selects a range in one document and chooses
  //    TextEdit > Services > "Orvlet: <action>" through the Accessibility API.
  const lines = {
    replace: "replace these words please",
    unicode: "Please rewrite: café ✓ 世界\nnew line kept 🙂",
    decline: "Second line untouched.",
    fail: "Fail on this phrase.",
    cancel: "Cancel while generating.",
    refused: "No Orvlet window can show this.",
    notRunning: "Orvlet is not running here.",
  };
  const original = `Keep this start. ${lines.replace}. Keep this end.\n${lines.unicode}\n${lines.decline}\n${lines.fail}\n${lines.cancel}\n${lines.refused}\n${lines.notRunning}\nLast line.\n`;
  await writeFile(docPath, original, "utf8");
  textEditLaunchedHere = (await run("/usr/bin/pgrep", ["-x", "TextEdit"])).code !== 0;
  await run("/usr/bin/open", ["-a", "TextEdit", docPath, "--args", "-ApplePersistenceIgnoreState", "YES"]);
  for (let attempt = 0; attempt < 50 && !textEditPid; attempt++) {
    const pgrep = await run("/usr/bin/pgrep", ["-x", "TextEdit"]);
    if (pgrep.code === 0) textEditPid = Number(pgrep.stdout.trim().split("\n")[0]);
    await sleep(200);
  }
  assert.ok(textEditPid, "TextEdit did not start");
  note(`TextEdit pid=${textEditPid} launchedHere=${textEditLaunchedHere}`);
  let documentText = original;
  for (let attempt = 0; attempt < 40; attempt++) {
    const read = await axTextEdit("read", String(textEditPid), docName);
    if (read.text === original) break;
    await sleep(250);
  }

  const same = (text: string) => text;
  async function scenario(name: string, options: { selection: string; action: SelectedTextAiAction; decision: Decision; expected: (text: string) => string; expectGeneration: boolean; expectedDialog?: string }) {
    decision = options.decision;
    const start = documentText.indexOf(options.selection);
    assert.ok(start >= 0, `${name}: selection not found in the document`);
    let selected: any = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      selected = await axTextEdit("select", String(textEditPid), docName, String(start), String(options.selection.length));
      if (selected.ok && selected.selectedText === options.selection) break;
      await sleep(300);
    }
    check(`${name}: TextEdit has the range selected in its key window`, selected?.ok === true && selected.selectedText === options.selection,
      JSON.stringify({ range: selected?.selectedRange, keyWindow: selected?.keyWindow, frontmost: selected?.frontmost }));
    const before = snapshot();
    const press = await axTextEdit("press-service", String(textEditPid), docName, title(options.action));
    check(`${name}: chose "${title(options.action)}" from TextEdit's Services menu`, press.ok === true && press.enabled === true &&
      actions.every((action) => press.orvletItemsInServicesMenu?.includes(title(action))), JSON.stringify(press));
    if (options.expectGeneration) await waitForCompletions(before.completions + 1);
    const expected = options.expected(documentText);
    let read: any = null;
    const deadline = Date.now() + (expected === documentText ? 4000 : 20_000);
    do {
      await sleep(250);
      read = await axTextEdit("read", String(textEditPid), docName);
    } while (read.text !== expected && Date.now() < deadline);
    if (expected === documentText) {
      await sleep(1500);
      read = await axTextEdit("read", String(textEditPid), docName);
    }
    const dialogs = await run("/usr/bin/python3", ["-I", AX_HELPER, "dialogs", String(textEditPid), "OK"]);
    const generation = generations[before.generations];
    const record = {
      selection: options.selection,
      press,
      after: read?.text,
      selectionAfter: read?.selectedText,
      dialogsDismissed: JSON.parse(dialogs.stdout.trim() || "[]"),
      generation: generation ? { actionId: generation.actionId, selectedText: generation.selectedText, result: generation.result } : null,
      completion: completions.length > before.completions ? completions.at(-1) : null,
    };
    results[name] = record;
    if (options.expectGeneration) {
      check(`${name}: the exact selection reached the chosen saved prompt once`,
        generations.length === before.generations + 1 && generation?.selectedText === options.selection &&
          generation.actionId === options.action.id && generation.prompt.startsWith(options.action.prompt) &&
          generation.prompt.split(JSON.stringify(options.selection)).length === 2,
        JSON.stringify(generation?.selectedText));
    } else {
      check(`${name}: nothing reached a renderer`, generations.length === before.generations);
    }
    check(`${name}: document text is as expected`, read?.text === expected, JSON.stringify(read?.text));
    const dialogTexts = (record.dialogsDismissed as Array<{ items: Array<{ value: string | null }> }>).flatMap((dialog) => dialog.items.map((item) => item.value ?? "")).filter(Boolean);
    if (options.expectedDialog) {
      check(`${name}: macOS shows the Service's English error`, dialogTexts.some((text) => text.includes(options.expectedDialog!)), JSON.stringify(dialogTexts));
    } else {
      check(`${name}: no alert appears in TextEdit`, record.dialogsDismissed.length === 0, JSON.stringify(dialogTexts));
    }
    documentText = read?.text ?? documentText;
    note(`${name}: dialogs=${dialogs.stdout.trim()}`);
    return record;
  }

  await scenario("textedit-replace", { selection: lines.replace, action: actionUpper, decision: "replace", expected: (text) => text.replace(lines.replace, lines.replace.toUpperCase()), expectGeneration: true });
  check("textedit-replace: Main accepted the one reviewed answer", completions.at(-1)?.replaced === true && completions.at(-1)?.acceptedByMain === true);

  await scenario("textedit-replace-unicode-multiline", { selection: lines.unicode, action: actionFormal, decision: "replace", expected: (text) => text.replace(lines.unicode, scriptedModel(actionFormal, lines.unicode)), expectGeneration: true });
  check("textedit-replace-unicode-multiline: Main accepted the reviewed answer", completions.at(-1)?.replaced === true && completions.at(-1)?.acceptedByMain === true);

  await scenario("textedit-decline", { selection: lines.decline, action: actionUpper, decision: "decline", expected: same, expectGeneration: true });
  check("textedit-decline: Don't replace answered Main with nothing", completions.at(-1)?.replaced === false);

  await scenario("textedit-failure", { selection: lines.fail, action: actionUpper, decision: "fail", expected: same, expectGeneration: true });
  check("textedit-failure: nothing was returned", completions.at(-1)?.replaced === false);
  check("textedit-failure: the person is told the selection was left unchanged", notices.some((message) => message.includes("left unchanged")));

  await scenario("textedit-cancel-while-generating", { selection: lines.cancel, action: actionUpper, decision: "cancel", expected: same, expectGeneration: true });
  check("textedit-cancel-while-generating: Cancel answered Main with nothing before a result existed",
    completions.at(-1)?.replaced === false && generations.at(-1)?.result === undefined);

  // Orvlet running but no window can show the dialog: Main refuses; macOS shows the English error.
  windowAvailable = false;
  await scenario("textedit-refused-no-window", { selection: lines.refused, action: actionUpper, decision: "replace", expected: same, expectGeneration: false, expectedDialog: SELECTED_TEXT_AI_SERVICE_REFUSED_MESSAGE });
  windowAvailable = true;

  // Orvlet not running: Main stops (socket removed); the Service cannot reach it and cannot start
  // the absent probe bundle, so it returns nothing.
  await main.dispose();
  check("Main stopped and removed its socket", !existsSync(main.socketPath));
  await scenario("textedit-not-running", { selection: lines.notRunning, action: actionUpper, decision: "replace", expected: same, expectGeneration: false, expectedDialog: SELECTED_TEXT_AI_SERVICE_UNAVAILABLE_MESSAGE });
  check("process arguments never contained a selection", argvLeaks.length === 0, JSON.stringify(argvLeaks.slice(0, 5)));
  results.argvSnapshots = argvSnapshots;
} catch (error) {
  check("harness completed without an exception", false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
} finally {
  // Close the scratch document and quit TextEdit only if this run started it.
  if (textEditPid) {
    await axTextEdit("dialogs", String(textEditPid), "OK");
    results.textEditClose = await axTextEdit("close", String(textEditPid), docName);
    await sleep(1000);
    if (textEditLaunchedHere) {
      results.textEditQuit = await axTextEdit("quit", String(textEditPid));
      await sleep(1500);
      results.textEditStillRunning = (await run("/usr/bin/pgrep", ["-x", "TextEdit"])).code === 0;
    }
  }
  // Uninstall through Main's own path: turning the feature off removes only this bundle's workflows.
  await main.applySettings({ sendToOrvletServices: false, selectedTextAiActions: actions }).catch((error) =>
    note(`uninstall failed: ${String(error)}`),
  );
  await main.dispose().catch(() => undefined);
  await computerUseHelper.terminate().catch(() => undefined);
  const removed = actions.every((action) => !existsSync(workflowFolder(action)));
  check("turning the feature off removed the installed workflows", removed);
  if (!removed) for (const action of actions) await rm(workflowFolder(action), { recursive: true, force: true });
  check("pbs no longer lists the actions", await waitForPbs(false));
  const servicesAfter = (await readdir(servicesDir).catch(() => [])).sort();
  check("~/Library/Services is back to its previous contents", JSON.stringify(servicesAfter) === JSON.stringify(servicesBefore),
    JSON.stringify({ servicesBefore, servicesAfter }));
  results.docOnDisk = existsSync(docPath) ? await readFile(docPath, "utf8") : null;
  results.checks = checks;
  results.phases = phases;
  results.notices = notices;
  results.reveals = reveals;
  results.completions = completions;
  results.generations = generations.map(({ prompt, ...rest }) => ({ ...rest, promptChars: prompt.length }));
  results.environment = { node: process.version, tempDir, socketPath: main.socketPath, tag, actions };
  await writeFile(join(OUT, "result.json"), JSON.stringify(results, null, 2));
  await writeFile(join(OUT, "run.log"), `${log.join("\n")}\n`);
  const failed = checks.filter((entry) => !entry.ok);
  note(`checks: ${checks.length - failed.length}/${checks.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}
