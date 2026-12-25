// Real desktop acceptance for popped-out diff, files and preview panes (row 1390,
// specs/side-pane-popout-v153-row-1390.md). Disposable profile and project; scripted loopback model.
// Run after rebuilding the renderer (`node scripts/run-production-build.mjs` in packages/desktop):
//   node --import tsx tests/fixtures/popout-diff-files-preview-real-app.mjs
// Each pane is popped out from its tab's context menu with ordinary pointer input. The fixture marks
// the pane's DOM with a probe attribute before pop-out: React never writes it, so finding it in the
// child and again after docking shows the same mounted subtree moved (no remount).
//   1. Git diff: changed-file diff keeps its rendered style (shadow-root stylesheets) in the child
//      and after docking, the "Changes to show" select opens and acts in the child, a system theme
//      change reaches the child, native resize, ordinary Dock back.
//   2. Files: a file opened from the sidebar file tree with an unsaved edit keeps its draft and
//      scroll offset, accepts typing in the child, its More menu opens in the child, then a native
//      close returns it with both edits and Save writes them.
//   3. Preview: a rendered Markdown preview keeps its scroll offset, switches Source/Preview from
//      the child's More menu, offers selection actions in the child, and docks back.
//   4. Image preview: the image is still loaded in the child and after Dock back.
//   5. Audio preview: a playing preview keeps its position and keeps playing in the child and
//      after Dock back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-popout-files-")));
const report = { base, checks: [], passed: false, childPageErrors: [] };
const repo = join(base, "proj");
await mkdir(join(repo, "src"), { recursive: true });
const notes = Array.from({ length: 220 }, (_, index) => `export const line${index} = ${index};`).join("\n") + "\n";
await writeFile(join(repo, "src/notes.ts"), notes);
await writeFile(join(repo, "src/app.ts"), "export function app() {\n  return 1;\n}\n");
const readme = ["# Pop-out preview", ""]
  .concat(Array.from({ length: 80 }, (_, index) => [`## Section ${index}`, "", `Paragraph ${index} of the rendered preview.`, ""]).flat())
  .join("\n");
await writeFile(join(repo, "README.md"), readme);
// A 1x1 PNG.
await writeFile(join(repo, "logo.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
// Twenty seconds of 8 kHz, 8-bit mono silence as PCM WAV.
const samples = 8000 * 20;
const wav = Buffer.alloc(44 + samples, 0x80);
wav.write("RIFF", 0, "ascii");
wav.writeUInt32LE(36 + samples, 4);
wav.write("WAVEfmt ", 8, "ascii");
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(8000, 28);
wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34);
wav.write("data", 36, "ascii");
wav.writeUInt32LE(samples, 40);
await writeFile(join(repo, "tone.wav"), wav);
const git = (...args) =>
  execFileSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", ...args], {
    cwd: repo,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
git("init", "-q");
git("add", ".");
git("commit", "-q", "-m", "fixture");
await writeFile(join(repo, "src/app.ts"), "export function app() {\n  return 'POPOUT-CHANGED';\n}\n");

const model = await startScriptedModel(() => undefined);
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "popout-files" });
const { page, app } = s;

async function until(predicate, label, ms = 20_000) {
  const start = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(200);
  }
}
const childWindows = () => app.windows().filter((w) => w !== page && !w.isClosed());
async function popOut(tabTrigger, label) {
  const before = childWindows().length;
  await tabTrigger.click({ button: "right" });
  await page.getByTestId("side-pane-pop-out").click();
  const child = await until(() => childWindows().length > before && childWindows().at(-1), `${label} child window`);
  child.on("pageerror", (error) => report.childPageErrors.push(`${label}: ${error.message}`));
  await page.getByText("This pane is open in a separate window.").first().waitFor({ timeout: 15_000 });
  return child;
}
async function dockWithButton(child, label) {
  const before = childWindows().length;
  // An ordinary pointer click on the child's own Dock back button.
  await child.getByRole("button", { name: "Dock back" }).click();
  await until(() => childWindows().length === before - 1, `${label} child closed by Dock back`);
}
async function nativeClose(child, label) {
  const before = childWindows().length;
  // Same effect as the window's close button: beforeunload runs before the document is destroyed.
  const childWindow = await app.browserWindow(child);
  await childWindow.evaluate((win) => win.close());
  await until(() => childWindows().length === before - 1, `${label} child closed natively`);
}
const near = (actual, expected) => Math.abs(actual - expected) <= 2;
// A kept scroll offset is the recorded one, limited to what the element can scroll to in its new
// window (a taller child cannot scroll as far down as the main window's shorter pane did).
async function openFromTree(name, folder) {
  if (!(await page.getByRole("treeitem").filter({ hasText: name }).count())) {
    if (!(await page.getByRole("treeitem").count())) {
      const project = page.getByTestId(`workspace-item-${repo}`);
      await project.hover();
      await project.getByRole("button", { name: "Show files", exact: true }).click();
    }
    if (folder) await page.getByRole("treeitem").filter({ hasText: folder }).first().click();
  }
  await page.getByRole("treeitem").filter({ hasText: name }).first().click();
}
const tabFor = (prefix, text) =>
  page.locator(`[role=tab][data-side-pane-tab-id^="${prefix}"]`).filter({ hasText: text }).first();

try {
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(3000);

  // 1. Git diff.
  report.step = "diff";
  await page.getByTestId("side-pane-toggle").click();
  // The side pane's Tools landing opens the Git changes pane as a side-pane tab ("Review" was renamed "Changes").
  await page.getByTestId("workbench-tools-landing").getByRole("button", { name: "Changes", exact: true }).click();
  const gitPane = page.getByTestId("git-pane").first();
  await until(async () => (await gitPane.innerText().catch(() => "")).includes("app.ts"), "changed file in the Git pane", 30_000);
  await gitPane.evaluate((el) => el.setAttribute("data-popout-probe", "git"));
  // The rendered diff: the computed style of its shadow-root code block, which depends on the
  // stylesheet its custom element adopts.
  const diffStyle = (target) =>
    target.evaluate(() => {
      const pre = document.querySelector('[data-testid="git-pane"] diffs-container')?.shadowRoot?.querySelector("pre");
      if (!pre) return null;
      const style = getComputedStyle(pre);
      return [style.display, style.fontFamily, style.whiteSpace, style.gridTemplateColumns === "none" ? "none" : "grid-columns"].join("|");
    });
  if (!(await diffStyle(page))) await gitPane.getByText("app.ts").first().click();
  const dockedDiffStyle = await until(() => diffStyle(page), "rendered diff in the docked Git pane", 30_000);
  const diffChild = await popOut(page.locator('[role=tab][data-side-pane-tab-id="git"]').first(), "diff");
  const childGit = diffChild.locator('[data-testid="git-pane"][data-popout-probe="git"]');
  await childGit.waitFor({ timeout: 15_000 });
  await until(async () => (await childGit.innerText()).includes("app.ts"), "diff listed in the child");
  await until(async () => (await diffStyle(diffChild)) === dockedDiffStyle, "the diff keeps its rendered style in the child");
  await diffChild.getByLabel("Changes to show").click();
  await diffChild.getByRole("listbox").waitFor({ timeout: 10_000 });
  assert.equal(await page.getByRole("listbox").count(), 0, "the select opened in the child, not the main window");
  await diffChild.getByRole("option").first().click();
  await until(async () => (await diffChild.getByRole("listbox").count()) === 0, "select closed after an ordinary click");
  const themeClass = (target) => target.evaluate(() => document.documentElement.className);
  for (const source of ["dark", "light"]) {
    await app.evaluate(({ nativeTheme }, value) => {
      nativeTheme.themeSource = value;
    }, source);
    await until(async () => (await themeClass(diffChild)) === (await themeClass(page)), `child theme follows ${source}`);
  }
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "system";
  });
  const diffWindow = await app.browserWindow(diffChild);
  await diffWindow.evaluate((win) => win.setSize(820, 600));
  await until(async () => (await diffChild.evaluate(() => window.innerWidth)) <= 820, "native resize");
  await childGit.waitFor();
  await diffChild.screenshot({ path: join(base, "diff-child.png") });
  await dockWithButton(diffChild, "diff");
  await page.locator('[data-testid="git-pane"][data-popout-probe="git"]').waitFor({ timeout: 15_000 });
  await until(async () => (await diffStyle(page)) === dockedDiffStyle, "the docked diff keeps its rendered style");
  report.checks.push("1390 diff: the same Git pane popped out with its diff styled, its select opened and acted in the child, theme changes followed, it resized, and Dock back returned the same styled pane");

  // 2. Files: file editor with an unsaved edit.
  report.step = "files";
  await openFromTree("notes.ts", "src");
  const editor = page.getByTestId("file-editor-content").last();
  await editor.waitFor({ timeout: 45_000 });
  await editor.click();
  await page.keyboard.press("Meta+ArrowDown");
  await page.keyboard.type("\n// DRAFT-IN-MAIN");
  await until(() => page.getByTestId("file-editor-save").last().isEnabled(), "draft dirty");
  await editor.evaluate((el) => el.closest(".cm-editor").setAttribute("data-popout-probe", "editor"));
  const scrollFacts = (el) => {
    const scroller = el.closest(".cm-editor").querySelector(".cm-scroller");
    return { top: scroller.scrollTop, height: scroller.scrollHeight, client: scroller.clientHeight };
  };
  report.filesMainScroll = await editor.evaluate(scrollFacts);
  const editorScroll = report.filesMainScroll.top;
  assert.ok(editorScroll > 0, "the editor is scrolled to its end");
  const filesChild = await popOut(tabFor("code-viewer:", "notes.ts"), "files");
  const childEditor = filesChild.locator('.cm-editor[data-popout-probe="editor"]');
  await childEditor.waitFor({ timeout: 15_000 });
  assert.ok((await childEditor.innerText()).includes("DRAFT-IN-MAIN"), "the unsaved draft moved with the editor");
  assert.ok(await filesChild.getByTestId("file-editor-save").isEnabled(), "the draft is still unsaved");
  try {
    await until(async () => {
      const { top, expected } = await childEditor.evaluate((el, recorded) => {
        const scroller = el.querySelector(".cm-scroller");
        return { top: scroller.scrollTop, expected: Math.min(recorded, Math.max(0, scroller.scrollHeight - scroller.clientHeight)) };
      }, editorScroll);
      return near(top, expected);
    }, "editor scroll offset kept");
    // Held, not just reached once: still there after the editor's own first measurements.
    await delay(1_000);
    const held = await childEditor.evaluate((el, recorded) => {
      const scroller = el.querySelector(".cm-scroller");
      return { top: scroller.scrollTop, expected: Math.min(recorded, Math.max(0, scroller.scrollHeight - scroller.clientHeight)) };
    }, editorScroll);
    assert.ok(near(held.top, held.expected), `editor scroll offset still kept after 1 s: ${JSON.stringify(held)}`);
  } finally {
    report.filesChildScroll = await childEditor.evaluate((el) => {
      const scroller = el.querySelector(".cm-scroller");
      return { top: scroller.scrollTop, height: scroller.scrollHeight, client: scroller.clientHeight };
    }).catch(() => null);
  }
  await childEditor.locator(".cm-content").click();
  await filesChild.keyboard.press("Meta+ArrowDown");
  await filesChild.keyboard.type("\n// DRAFT-IN-CHILD");
  await until(async () => (await childEditor.innerText()).includes("DRAFT-IN-CHILD"), "typing in the child");
  await filesChild.getByRole("button", { name: "More" }).click();
  await filesChild.getByRole("menu").waitFor({ timeout: 10_000 });
  assert.equal(await page.getByRole("menu").count(), 0, "the More menu opened in the child");
  await filesChild.keyboard.press("Escape");
  await until(async () => (await filesChild.getByRole("menu").count()) === 0, "More menu closed with Escape in the child");
  await nativeClose(filesChild, "files");
  const dockedEditor = page.locator('.cm-editor[data-popout-probe="editor"]');
  await dockedEditor.waitFor({ timeout: 15_000 });
  const dockedText = await dockedEditor.innerText();
  assert.ok(dockedText.includes("DRAFT-IN-MAIN") && dockedText.includes("DRAFT-IN-CHILD"));
  await page.getByTestId("file-editor-save").last().click();
  await until(async () => !(await page.getByTestId("file-editor-save").last().isEnabled()), "draft saved");
  const saved = await readFile(join(repo, "src/notes.ts"), "utf8");
  assert.ok(saved.includes("DRAFT-IN-MAIN") && saved.includes("DRAFT-IN-CHILD"), "Save wrote both edits");
  report.checks.push("1390 files: the same file editor kept its unsaved draft and scroll in the child, accepted typing, opened its menu there, returned on native close and saved both edits");

  // 3. Rendered Markdown preview.
  report.step = "preview";
  await openFromTree("README.md");
  const previewButton = page.getByTestId("preview-pane-markdown-preview").last();
  if (await previewButton.count()) await previewButton.click();
  const preview = page.locator("[data-markdown-preview]").last();
  await preview.waitFor({ timeout: 30_000 });
  await preview.evaluate((el) => {
    el.setAttribute("data-popout-probe", "markdown");
    el.scrollTop = 400;
  });
  const previewScroll = await preview.evaluate((el) => el.scrollTop);
  assert.ok(previewScroll > 0);
  const previewChild = await popOut(tabFor("code-viewer:", "README.md"), "preview");
  const childPreview = previewChild.locator('[data-markdown-preview][data-popout-probe="markdown"]');
  await childPreview.waitFor({ timeout: 15_000 });
  await until(async () => {
    const { top, expected } = await childPreview.evaluate((el, recorded) => ({ top: el.scrollTop, expected: Math.min(recorded, Math.max(0, el.scrollHeight - el.clientHeight)) }), previewScroll);
    return near(top, expected);
  }, "preview scroll offset kept");
  await previewChild.getByRole("button", { name: "More" }).click();
  await previewChild.getByRole("menuitemradio", { name: "Source" }).click();
  await until(async () => (await previewChild.locator("[data-markdown-preview]").count()) === 0, "Source mode chosen in the child");
  await previewChild.getByRole("button", { name: "More" }).click();
  await previewChild.getByRole("menuitemradio", { name: "Preview" }).click();
  const reRendered = previewChild.locator("[data-markdown-preview]").last();
  await reRendered.waitFor({ timeout: 15_000 });
  await reRendered.getByText("Paragraph 0 of the rendered preview.", { exact: true }).click({ clickCount: 3 });
  await previewChild.locator("[data-conversation-selection-tooltip]").waitFor({ timeout: 10_000 });
  assert.equal(await page.locator("[data-conversation-selection-tooltip]").count(), 0, "selection actions are in the child");
  await previewChild.keyboard.press("Escape");
  await reRendered.evaluate((el) => {
    el.setAttribute("data-popout-probe", "markdown-2");
    el.scrollTop = 250;
  });
  const reRenderedScroll = await reRendered.evaluate((el) => el.scrollTop);
  await dockWithButton(previewChild, "preview");
  const dockedPreview = page.locator('[data-markdown-preview][data-popout-probe="markdown-2"]');
  await dockedPreview.waitFor({ timeout: 15_000 });
  await until(async () => {
    const { top, expected } = await dockedPreview.evaluate((el, recorded) => ({ top: el.scrollTop, expected: Math.min(recorded, Math.max(0, el.scrollHeight - el.clientHeight)) }), reRenderedScroll);
    return near(top, expected);
  }, "docked preview scroll offset kept");
  report.checks.push("1390 preview: the same rendered Markdown preview kept its scroll in the child, switched Source/Preview from the child's menu, offered selection actions there and docked back with its scroll");

  // 4. Image preview.
  report.step = "image";
  await openFromTree("logo.png");
  const image = page.locator('img[alt="logo.png"]').last();
  await image.waitFor({ timeout: 30_000 });
  await image.evaluate((el) => el.setAttribute("data-popout-probe", "image"));
  const imageChild = await popOut(tabFor("code-viewer:", "logo.png"), "image");
  const childImage = imageChild.locator('img[data-popout-probe="image"]');
  await childImage.waitFor({ timeout: 15_000 });
  assert.ok(await childImage.evaluate((el) => el.complete && el.naturalWidth > 0), "the image is loaded in the child");
  await dockWithButton(imageChild, "image");
  const dockedImage = page.locator('img[data-popout-probe="image"]');
  await dockedImage.waitFor({ timeout: 15_000 });
  assert.ok(await dockedImage.evaluate((el) => el.complete && el.naturalWidth > 0));
  report.checks.push("1390 image preview: the same loaded image moved to the child and back");

  // 5. Audio preview.
  report.step = "audio";
  await openFromTree("tone.wav");
  const audio = page.locator("audio").last();
  await audio.waitFor({ timeout: 30_000 });
  await until(() => audio.evaluate((el) => el.readyState >= 1), "audio metadata", 30_000);
  await audio.evaluate(async (el) => {
    el.setAttribute("data-popout-probe", "audio");
    el.currentTime = 4;
    await el.play();
  });
  const playing = (target) =>
    target.locator('audio[data-popout-probe="audio"]').evaluate((el) => ({ paused: el.paused, time: el.currentTime }));
  await until(async () => !(await playing(page)).paused, "audio playing before pop-out");
  const audioChild = await popOut(tabFor("code-viewer:", "tone.wav"), "audio");
  await until(async () => {
    const state = await playing(audioChild);
    return !state.paused && state.time >= 4;
  }, "audio keeps its position and keeps playing in the child", 15_000);
  const childTime = (await playing(audioChild)).time;
  await dockWithButton(audioChild, "audio");
  await until(async () => {
    const state = await playing(page);
    return !state.paused && state.time >= childTime;
  }, "audio keeps its position and keeps playing after Dock back", 15_000);
  await page.locator('audio[data-popout-probe="audio"]').evaluate((el) => el.pause());
  report.checks.push("1390 audio preview: the same playing audio element kept its position and kept playing in the child and after Dock back");

  assert.equal(childWindows().length, 0, "no child window remains");
  assert.deepEqual(s.pageErrors, []);
  assert.deepEqual(report.childPageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  for (const [index, child] of childWindows().entries()) {
    await child.screenshot({ path: join(base, `failure-child-${index}.png`) }).catch(() => {});
  }
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;
