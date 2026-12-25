// Real desktop acceptance for the file editor rows (1308 editable multibuffer, 117 ghost text,
// 1246 next-action preview). Isolated HOME, mock keychain, a disposable Git project and a scripted
// loopback model that serves both chat and raw /v1/completions (fill-in-the-middle). No network.
// Real-model mode (row 1246): ORVLET_TEST_NEXT_GGUF=<local .gguf> runs the "next" phase against
// llama.cpp's llama-server (ORVLET_TEST_LLAMA_SERVER, default /opt/homebrew/bin/llama-server) on its own
// loopback port with reasoning off, instead of the scripted model. The model's answer is recorded,
// not pinned: the widget must show its first step, and an anchored edit (when the model gives one)
// must go through the diff review. Only EDITOR_PHASES=next is supported in this mode.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const REAL_GGUF = process.env.ORVLET_TEST_NEXT_GGUF;
const real = Boolean(REAL_GGUF);
if (real && !existsSync(REAL_GGUF)) throw new Error("ORVLET_TEST_NEXT_GGUF must be a local .gguf file.");
const phases = new Set((process.env.EDITOR_PHASES ?? (real ? "next" : "multibuffer,ghost,next")).split(","));
if (real && [...phases].some((phase) => phase !== "next")) throw new Error("Real-model mode runs only EDITOR_PHASES=next.");
const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-editor-")));
const report = { base, realModel: real ? REAL_GGUF.split("/").at(-1) : null, checks: [], passed: false };
const repo = join(base, "proj");
await mkdir(join(repo, "src"), { recursive: true });
await writeFile(join(repo, "src/math.ts"), "export function add(a: number, b: number) {\n  return a + b; // total\n}\n");
await writeFile(join(repo, "src/util.ts"), "export const total = 1; // total\nexport function twice(n: number) {\n  return n + n; // total\n}\n");
await writeFile(join(repo, "src/mul.ts"), "export function mul(a: number, b: number) {\n  \n}\n");
for (const a of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.test"], ["config", "user.name", "T"], ["add", "."], ["commit", "-qm", "init"]]) {
  execFileSync("git", a, { cwd: repo });
}
const NEXT = {
  intent: "Adding arithmetic helpers",
  steps: [
    {
      title: "Guard add against NaN",
      kind: "edit",
      path: "src/math.ts",
      preview: "if (Number.isNaN(a) || Number.isNaN(b)) return NaN;\nreturn a + b;",
      edit: { original: "return a + b;", replacement: "if (Number.isNaN(a) || Number.isNaN(b)) return NaN;\n  return a + b;" },
    },
    { title: "Add a test for mul", kind: "test", path: "src/mul.ts", preview: "test(\"mul\", () => {\n  expect(mul(2, 3)).toBe(6);\n});" },
  ],
};
/** llama-server on a free loopback port (never Ollama's 11434), reasoning off; requests are counted from its log. */
async function startLlamaServer(gguf) {
  const port = await new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  const binary = process.env.ORVLET_TEST_LLAMA_SERVER ?? "/opt/homebrew/bin/llama-server";
  const child = spawn(binary, ["-m", gguf, "--host", "127.0.0.1", "--port", String(port), "-c", "16384", "--jinja", "--reasoning", "off", "--offline"], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const log = [];
  child.stdout.on("data", (c) => log.push(String(c)));
  child.stderr.on("data", (c) => log.push(String(c)));
  for (let i = 0; i < 480; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false)) break;
    await delay(250);
  }
  const served = () => log.join("").split("\n").filter((l) => /print_timing.*prompt eval time/u.test(l)).length;
  return {
    port,
    // The scripted model's request log is replaced by llama-server's served-task count.
    requests: { get length() { return served(); }, filter: () => [], some: () => true, find: () => undefined, map: () => [] },
    served,
    logTail: () => log.join("").split("\n").slice(-12),
    close: () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} },
  };
}
const model = real
  ? await startLlamaServer(REAL_GGUF)
  : await startScriptedModel((text, body, offersTools, kind) => {
      if (kind === "completions") return text.includes("<|fim_prefix|>") ? { text: "return a * b;" } : { text: "" };
      if (!offersTools && text.includes('Answer with only a JSON object: {\\"intent\\"')) return { text: JSON.stringify(NEXT) };
      return undefined;
    });
const s = await launchDesktop({
  modelPort: model.port,
  workspaces: [repo],
  name: "editor",
  ...(real ? { extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" }, watchdogMs: 900_000 } : {}),
});
const { page } = s;
const sleep = delay;
async function until(predicate, label, ms = 30_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await sleep(250);
  }
}
/** Document text of the last editor, without widgets (ghost text, next-action previews). */
function docText() {
  return page.locator(".cm-content").last().evaluate((el) => {
    const copy = el.cloneNode(true);
    for (const widget of copy.querySelectorAll(".cm-ghost-text, .cm-ghost-block, .cm-ghost-hint, .cm-inline-next-action, [contenteditable=false]")) widget.remove();
    return Array.from(copy.querySelectorAll(".cm-line")).map((line) => line.textContent).join("\n");
  });
}
async function openFind() {
  // Side pane → Tools → Find in files (under More tools when it is not listed).
  if (!(await page.getByTestId("find-in-files-query").isVisible().catch(() => false))) {
    // An open Find in files tab is selected; otherwise one is opened from Tools.
    const tab = page.locator("[data-side-pane-tab-id]").filter({ hasText: /Find in files/u }).first();
    if (await tab.isVisible().catch(() => false)) await tab.click();
    else {
      const item = page.locator('[data-side-pane-open-tab-item="find-in-files"]').first();
      if (!(await item.isVisible().catch(() => false))) await page.getByRole("button", { name: "More tools" }).first().click();
      await item.click();
    }
  }
  await page.getByTestId("find-in-files-query").waitFor();
}
try {
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await sleep(3000);
  await page.getByTestId("side-pane-toggle").click();

  if (phases.has("multibuffer")) {
    report.step = "multibuffer";
    await openFind();
    await page.getByTestId("find-in-files-query").fill("// total");
    await page.getByTestId("find-in-files-search").click();
    await page.getByTestId("find-in-files-open-editor").first().waitFor();
    await page.getByTestId("find-in-files-open-editor").first().click();
    const editor = page.getByTestId("find-in-files-multibuffer-editor");
    await editor.waitFor();
    const content = editor.locator(".cm-content");
    await content.waitFor();
    report.multibufferText = (await content.innerText()).slice(0, 800);
    // Select every "total" comment word with select-all-occurrences and replace it in one transaction.
    // Select the first "total" comment word, then add the next occurrences (Cmd+D, select next
    // occurrence) so one typed change edits three excerpts in two files.
    await page.locator(".cm-line", { hasText: "// total" }).first().click();
    await page.keyboard.press("End");
    for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Meta+D");
    await page.keyboard.press("Meta+D");
    await page.keyboard.press("Meta+D");
    report.selections = await content.evaluate((el) => el.closest(".cm-editor")?.querySelectorAll(".cm-selectionBackground").length ?? 0);
    await page.keyboard.type("sum");
    await sleep(500);
    await page.screenshot({ path: join(base, "multibuffer-edited.png") });
    await page.getByTestId("find-in-files-multibuffer-preview").click();
    await sleep(800);
    await page.screenshot({ path: join(base, "multibuffer-preview.png") });
    report.previewText = (await page.getByTestId("find-in-files-multibuffer-diff").innerText().catch(() => "")).slice(0, 1200);
    await page.getByTestId("find-in-files-multibuffer-save").click();
    await until(async () => (await readFile(join(repo, "src/util.ts"), "utf8")).includes("// sum"), "util.ts saved");
    const math = await readFile(join(repo, "src/math.ts"), "utf8");
    const util = await readFile(join(repo, "src/util.ts"), "utf8");
    report.savedMath = math;
    report.savedUtil = util;
    assert.equal(math, "export function add(a: number, b: number) {\n  return a + b; // sum\n}\n");
    // Cmd+D adds the next occurrence of the word, so the identifier `total` is renamed too.
    assert.equal(util, "export const sum = 1; // sum\nexport function twice(n: number) {\n  return n + n; // sum\n}\n");
    assert.equal(report.selections, 4, "four selections across two files");
    report.saveStatus = await page.getByTestId("find-in-files-multibuffer-save-status").innerText().catch(() => "");
    report.checks.push("1308: Find in files, Open in editor showed one combined editor of matching lines from two files; one typed change with four selections (Cmd+D next occurrence) edited three excerpts in two files; Preview changes showed the diffs; Save all changed files wrote both files exactly, leaving unseen text unchanged");
    await page.getByTestId("find-in-files-multibuffer-back").click().catch(() => {});
  }

  if (phases.has("ghost") || phases.has("next")) {
    report.step = "enable completions";
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-appearance").click();
    // File editor settings are on Appearance → Editor (sub-tabs since the layout pass).
    await page.getByRole("tab", { name: "Editor", exact: true }).click();
    const toggle = page.getByTestId("file-editor-setting-aiCompletions");
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
    await until(async () => (await toggle.getAttribute("aria-checked")) === "true", "AI completions on");
    await page.getByRole("combobox", { name: "Fill-in-the-middle format" }).click();
    await page.getByRole("option", { name: /Qwen/u }).click();
    await page.screenshot({ path: join(base, "completion-settings.png") });
    await page.getByTestId("settings-back-button").click();
    report.checks.push("117: Settings, Appearance, File editor: AI completions on and fill-in-the-middle format Qwen for the keyless local provider");
  }

  if (phases.has("ghost")) {
    report.step = "ghost text";
    if (!(await page.getByTestId("side-pane-toggle").getAttribute("aria-label"))?.includes("Collapse")) await page.getByTestId("side-pane-toggle").click();
    await openFind();
    await page.getByTestId("find-in-files-query").fill("export function mul");
    await page.getByTestId("find-in-files-search").click();
    await page.getByText(/export function mul/u).last().click();
    const line = page.locator(".cm-line").nth(1);
    await line.waitFor({ timeout: 15_000 });
    await page.screenshot({ path: join(base, "editor-open.png") });
    await line.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" ");
    const ghost = page.locator(".cm-ghost-text");
    await ghost.first().waitFor({ timeout: 15_000 });
    report.ghostText = await ghost.first().innerText();
    const fim = model.requests.find((r) => r.completions);
    assert.ok(fim, "a raw /v1/completions request was sent");
    assert.match(fim.text, /<\|fim_prefix\|>[\s\S]*<\|fim_suffix\|>[\s\S]*<\|fim_middle\|>/u);
    assert.ok(!fim.text.includes(repo), "no absolute path is sent to the model");
    await page.screenshot({ path: join(base, "ghost.png") });
    await page.keyboard.press("Tab");
    await until(async () => (await docText()).includes("return a * b;"), "Tab accepted the suggestion");
    await page.keyboard.press("Meta+S");
    await until(async () => (await readFile(join(repo, "src/mul.ts"), "utf8")).includes("return a * b;"), "file saved");
    report.checks.push("117: typing in src/mul.ts sent one Qwen FIM request to the local endpoint; grey ghost text 'return a * b;' appeared; Tab inserted it; Cmd+S saved it");
  }

  if (phases.has("next")) {
    report.step = "next action";
    if (!phases.has("ghost")) {
      // Without the ghost phase, save src/mul.ts by hand so the flow spans two files.
      await openFind();
      await page.getByTestId("find-in-files-query").fill("export function mul");
      await page.getByTestId("find-in-files-search").click();
      await page.getByText(/export function mul/u).last().click();
      const mulLine = page.locator(".cm-line").nth(1);
      await mulLine.waitFor({ timeout: 15_000 });
      await mulLine.click();
      await page.keyboard.press("End");
      await page.keyboard.type("return a * b;");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Meta+S");
      await until(async () => (await readFile(join(repo, "src/mul.ts"), "utf8")).includes("return a * b;"), "mul.ts saved from the editor");
    }
    // Edit flow tracks saves made in the file editor; a second saved file makes a multi-file flow.
    await openFind();
    await page.getByTestId("find-in-files-query").fill("export function add");
    await page.getByTestId("find-in-files-search").click();
    await page.getByText(/export function add/u).last().click();
    await page.locator(".cm-line", { hasText: "return a + b" }).first().waitFor({ timeout: 15_000 });
    await page.locator(".cm-line", { hasText: "return a + b" }).first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" // checked");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+S");
    await until(async () => (await readFile(join(repo, "src/math.ts"), "utf8")).includes("// checked"), "math.ts saved from the editor");
    await page.getByTestId("file-editor-edit-flow").first().waitFor({ timeout: 15_000 });
    report.editFlowPanel = await page.getByTestId("file-editor-edit-flow").first().innerText();
    const widget = page.locator(".cm-inline-next-action");
    const suggest = page.getByRole("button", { name: /Suggest next steps/u });
    await sleep(3000);
    const turnsBefore = model.requests.filter((r) => r.offersTools).length;
    report.nextActionTrigger = "automatic";
    if (!(await widget.count()) && (await suggest.count())) {
      report.nextActionTrigger = "Suggest next steps button";
      await suggest.first().click();
    }
    await widget.first().waitFor({ timeout: real ? 180_000 : 30_000 });
    report.nextActionText = await widget.first().innerText();
    if (real) {
      report.editFlowPanelAfter = await page.getByTestId("file-editor-edit-flow").first().innerText();
      report.modelServedTasks = model.served();
      assert.match(report.nextActionText, /Suggested next action: \S/u);
      await page.screenshot({ path: join(base, "next-action.png") });
      const review = widget.first().getByText("Review edit");
      report.anchoredEditOffered = (await review.count()) > 0;
      if (report.anchoredEditOffered) {
        await review.click();
        await page.getByTestId("inline-edit-panel").waitFor();
        report.reviewDiff = (await page.getByTestId("inline-edit-diff").innerText()).slice(0, 600);
        await page.screenshot({ path: join(base, "next-action-review.png") });
        const savedBefore = await readFile(join(repo, "src/math.ts"), "utf8");
        await page.getByTestId("inline-edit-accept").click();
        await page.getByTestId("inline-edit-panel").waitFor({ state: "detached" });
        assert.equal(await readFile(join(repo, "src/math.ts"), "utf8"), savedBefore, "accepting changes the draft, not the file");
        report.checks.push("1246 (real model): the model's anchored edit opened the diff review; Accept changed only the draft");
      } else if (await widget.count()) {
        await widget.first().getByText("Dismiss").click();
        await widget.first().waitFor({ state: "detached" });
        report.checks.push("1246 (real model): no anchored edit in the answer; Dismiss removed the preview");
      }
      report.checks.push(`1246 (real model): after saves in two files the local model's first step appeared beside the cursor: ${JSON.stringify(report.nextActionText.slice(0, 300))}`);
    } else {
    assert.match(report.nextActionText, /Suggested next action: Guard add against NaN/u);
    assert.match(report.nextActionText, /Edit preview/u);
    assert.match(report.nextActionText, /if \(Number\.isNaN\(a\) \|\| Number\.isNaN\(b\)\) return NaN;\nreturn a \+ b;/u);
    await page.screenshot({ path: join(base, "next-action.png") });
    // Review edit opens the existing diff review; Accept changes the draft only (no save, no model call).
    const requestsBeforeReview = model.requests.length;
    await widget.first().getByText("Review edit").click();
    await page.getByTestId("inline-edit-panel").waitFor();
    report.reviewDiff = (await page.getByTestId("inline-edit-diff").innerText()).slice(0, 600);
    assert.match(report.reviewDiff, /Number\.isNaN/u);
    await page.screenshot({ path: join(base, "next-action-review.png") });
    await page.getByTestId("inline-edit-accept").click();
    await page.getByTestId("inline-edit-panel").waitFor({ state: "detached" });
    await until(async () => (await docText()).includes("if (Number.isNaN(a)"), "draft has the reviewed edit");
    assert.ok(!(await readFile(join(repo, "src/math.ts"), "utf8")).includes("Number.isNaN"), "accepting changes the draft, not the file");
    assert.equal(model.requests.length, requestsBeforeReview, "reviewing and accepting sends no model request");
    // Focus returns to the page after the dialog; put it back in the editor before undoing.
    await page.locator(".cm-line", { hasText: "export function add" }).last().click();
    await page.keyboard.press("Meta+Z");
    await sleep(800);
    report.afterUndo = await docText();
    report.editorsOpen = await page.locator(".cm-content").count();
    await page.screenshot({ path: join(base, "after-undo.png") });
    await until(async () => !(await docText()).includes("if (Number.isNaN(a)"), "one undo reverts the accepted edit");
    report.checks.push("1246: Review edit opened the diff review for the anchored replacement; Accept changed the editor draft as one undoable change without saving or a model request; Cmd+Z reverted it");
    if (await widget.count()) {
      await widget.first().getByText("Dismiss").click();
      await widget.first().waitFor({ state: "detached" });
    }
    assert.ok(model.requests.some((r) => !r.offersTools && r.text.includes("Answer with only a JSON object")), "one edit-flow synthesis request (no tools)");
    assert.equal(model.requests.filter((r) => r.offersTools).length, turnsBefore, "no agent turn or tool ran");
    report.checks.push("1246: after saves in two files, the edit-flow answer's first step appeared beside the cursor as 'Suggested next action: Guard add against NaN' with a multi-line Edit preview rendered as text; no agent turn or tool ran");
    }
  }
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  report.modelRequests = model.requests.map((r) => ({ completions: Boolean(r.completions), offersTools: r.offersTools, size: r.text.length }));
  if (real) report.llamaLogTail = model.logTail();
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify({ ...report, modelRequests: undefined }, null, 1));
}
if (!report.passed) process.exitCode = 1;
