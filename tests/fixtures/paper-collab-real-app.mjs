// Real collaboration case for specs/latex-paper-workspace.md (ledger row 1481) on the loopback
// co-edit path of specs/collab-coediting-multi-guest-row1247.md. The built Orvlet app is the host of
// the synthetic multi-file LaTeX paper. Two scripted guests (the guest page's own CoeditGuestClient
// over loopback HTTPS, pinned to the dialog's certificate fingerprint) and the host's CodeMirror edit
// `sections/results.tex` at the same time; the host saves the converged text. The built CLI
// (`dist/orvlet.cjs paper`, outbound IP denied by sandbox-exec) then checks the converged paper,
// repairs every error it introduced or kept as single-span backed-up edits, and resolves review
// comments made before the session against the co-edited file.
// Run from the repository root (after building packages/desktop and the CLI) with:
//   node --import tsx tests/fixtures/paper-collab-real-app.mjs [evidence-dir]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { CoeditGuestClient } from "../../packages/desktop/src/renderer/collab-guest/coeditClient.ts";
import { call, freePort, launchPaperDesktop, pinCertificate } from "./paper-collab-helpers.mjs";
import { prepareWave20Home, waitFor } from "./wave20-editor-library-helpers.mjs";

const execFileAsync = promisify(execFile);
const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const desktopPath = join(sourceRoot, "packages/desktop");
const cliPath = join(sourceRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const paperFixture = join(sourceRoot, "apps/orvlet-cli/packages/cli/test/fixtures/latex-paper");
const FILE = "sections/results.tex";
const ALICE_LINE = "Alice adds context from~\\cite{kaplan2020scalng}.\n";
const BOB_LINE = "Bob: the exponents are in Table~\\ref{tab:result}.\n";
const HOST_TEXT = "Host note ";
const BOB_DELETES = " (synthetic)";

const model = await startFakeModel([{ text: ["Ready to share the paper."] }]);
const mainTex = await readFile(join(paperFixture, "main.tex"), "utf8");
const fixture = await prepareWave20Home(model.port, "main.tex", mainTex);
await cp(paperFixture, fixture.workspace, { recursive: true, force: false, errorOnExist: false });
const output = resolve(process.argv[2] ?? join(fixture.home, "paper-collab-evidence"));
await mkdir(output, { recursive: true });
const sandboxProfile = join(fixture.home, "deny-network.sb");
await writeFile(sandboxProfile, "(version 1)\n(allow default)\n(deny network-outbound (remote ip))\n(deny network-bind (local ip))\n");

const report = { scope: "Built Orvlet app as host of a multi-file LaTeX paper, two scripted loopback guests, built CLI paper check/repair/comments on the converged file", checks: [], cli: [], pageErrors: [], passed: false };
const check = (text) => {
  report.checks.push(text);
  console.log(`paper-collab: ${text}`);
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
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
const watchdog = setTimeout(kill, 600_000);
process.once("exit", kill);

/** The built CLI's `paper` command in the workspace, isolated HOME, outbound IP denied. */
async function paper(name, ...args) {
  const step = String(report.cli.length + 1).padStart(2, "0");
  let code = 0;
  let stdout = "";
  let stderr = "";
  try {
    ({ stdout, stderr } = await execFileAsync("sandbox-exec", ["-f", sandboxProfile, process.execPath, cliPath, "paper", "--cwd", fixture.workspace, ...args], {
      env: { PATH: process.env.PATH, HOME: fixture.home, ORVLET_TELEMETRY_DISABLED: "1", LANG: "en_US.UTF-8" },
      timeout: 60_000,
    }));
  } catch (error) {
    if (typeof error.code !== "number") throw error;
    ({ code, stdout, stderr } = error);
  }
  const scrub = (text) => text.replaceAll(fixture.home, "$HOME");
  await writeFile(join(output, `cli-${step}-${name}.out`), scrub(stdout));
  await writeFile(join(output, `cli-${step}-${name}.err`), scrub(stderr));
  report.cli.push({ step, name, argv: ["paper", ...args].map(scrub), exit: code });
  return { code, stdout, stderr };
}

async function sourceHashes() {
  const hashes = {};
  const walk = async (directory, prefix) => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if ([".orvlet", "build", ".git"].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else if (entry.isFile()) hashes[`${prefix}${entry.name}`] = sha256(await readFile(path));
    }
  };
  await walk(fixture.workspace, "");
  return hashes;
}

async function backups() {
  const root = join(fixture.workspace, ".orvlet/paper/backups");
  const found = [];
  for (const stamp of (await readdir(root).catch(() => [])).sort()) found.push({ stamp, bytes: await readFile(join(root, stamp, FILE)) });
  return found;
}

function editorText() {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-line')].map((line) => line.textContent).join("\n"),
  );
}

const guests = [];
try {
  console.log("Paper collab real-app directory:", fixture.home);
  const original = await readFile(join(fixture.workspace, FILE), "utf8");
  const hashesBefore = await sourceHashes();

  // Review comments made before the session, on the pristine sources.
  assert.equal((await paper("comment-add-results", "comment", "add", "--file", FILE, "--quote", "lists the fitted exponents", "--author", "Ada", "--body", "Say which runs these come from.")).code, 0);
  assert.equal((await paper("comment-add-caption", "comment", "add", "--file", FILE, "--quote", BOB_DELETES.trim(), "--author", "Ada", "--body", "Drop this before submission.")).code, 0);
  assert.equal((await paper("comment-add-method", "comment", "add", "--file", "sections/method.tex", "--quote", "We model the loss as a power law", "--author", "Ada", "--body", "Cite the original fit.")).code, 0);
  const listedBefore = JSON.parse((await paper("comment-list-before", "comment", "list", "--all", "--json")).stdout);
  assert.deepEqual(listedBefore.map((item) => [item.file, item.line, item.anchorState]), [
    [FILE, 2, "anchored"],
    [FILE, 22, "anchored"],
    ["sections/method.tex", 2, "anchored"],
  ]);
  check("three review comments anchored on the pristine paper (results.tex lines 2 and 22, method.tex line 2)");

  app = await launchPaperDesktop({ fixture, sourceRoot, desktopPath, onPid: (value) => (pid = value) });
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await waitFor(async () => {
    for (const candidate of app.windows()) if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    return false;
  }, "the real desktop window", 120_000);
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));

  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Prepare the paper for coauthors.");
  await composer.press("Enter");
  await page.getByText("Ready to share the paper.").first().waitFor({ timeout: 60_000 });
  check("a real task answered through the window's Local Host and the scripted model");
  await composer.fill("/collab");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  const dialog = page.getByTestId("collab-dialog");
  await dialog.waitFor();
  await page.getByTestId("collab-address").click();
  await page.getByRole("option", { name: /This Mac only: 127\.0\.0\.1/u }).click();
  const port = await freePort();
  await dialog.getByLabel("Port").fill(String(port));
  await page.getByTestId("collab-start").click();
  await page.getByTestId("collab-code").waitFor();
  assert.equal((await page.getByTestId("collab-url").innerText()).trim(), `https://127.0.0.1:${port}/`);
  const fingerprint = /([0-9A-F]{2}(?::[0-9A-F]{2}){31})/u.exec(await dialog.innerText())?.[1];
  assert.ok(fingerprint, "the dialog shows the SHA-256 fingerprint");
  const ca = await pinCertificate(port, fingerprint);
  check("sharing started on This Mac only; the guests pinned the certificate after matching the dialog's fingerprint");

  const joinGuest = async (name) => {
    const code = (await page.getByTestId("collab-code").innerText()).trim();
    const reply = await call(port, ca, { method: "POST", path: "/api/v1/join", body: { code, name } });
    assert.equal(reply.status, 200, `${name} joined: ${JSON.stringify(reply.body)}`);
    return { name, token: reply.body.token };
  };
  const alice = await joinGuest("Alice");
  await dialog.getByTestId("collab-guest").filter({ hasText: "Alice" }).waitFor();
  await dialog.getByRole("button", { name: "New code", exact: true }).click();
  await page.getByTestId("collab-code").waitFor();
  const bob = await joinGuest("Bob");
  await dialog.getByTestId("collab-guest").filter({ hasText: "Bob" }).waitFor();
  assert.match(await dialog.innerText(), /Guests \(2 of 4\)/u);
  check("Alice and Bob joined with successive host-issued single-use codes");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  // The host opens the paper section from the project's file tree and starts co-editing it.
  const project = page.getByTestId(`workspace-item-${fixture.workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  // Rows carry the workspace-relative path as their title.
  const sectionsRow = page.locator('[role="treeitem"][title="sections"]');
  await sectionsRow.click();
  await waitFor(async () => (await sectionsRow.getAttribute("aria-expanded")) === "true", "the sections folder to expand");
  await page.locator(`[role="treeitem"][title="${FILE}"]`).click();
  const editor = page.getByTestId("file-editor-content");
  await editor.waitFor({ timeout: 45_000 });
  await page.getByTestId("file-editor-coedit").click();
  await page.getByTestId("file-editor-coedit-status").filter({ hasText: "Co-editing with Alice, Bob" }).waitFor();
  check(`the host's file editor opened ${FILE} and started co-editing with Alice and Bob`);

  for (const guest of [alice, bob]) {
    const transport = {
      get: (path, signal) => call(port, ca, { path: `/api/v1/${path}`, token: guest.token, signal }),
      post: (path, body) => call(port, ca, { method: "POST", path: `/api/v1/${path}`, token: guest.token, body }),
    };
    const ended = [];
    const client = new CoeditGuestClient(transport, { name: guest.name, color: "#000" }, { onEnded: (reason) => ended.push(reason) });
    const loop = new AbortController();
    void client.run(loop.signal);
    guests.push({ ...guest, client, loop, ended });
  }
  const texts = async () => ({ host: await editorText(), alice: guests[0].client.peer?.text.toString() ?? null, bob: guests[1].client.peer?.text.toString() ?? null });
  const same = (value) => value.host === value.alice && value.host === value.bob;
  await waitFor(async () => same(await texts()) && (await editorText()) === original, "both guests' initial sync of the paper section");
  check("both guests received the host's copy of the paper section");

  // Everyone edits at once: Alice writes a new first line, Bob deletes a caption phrase and appends a
  // line, the host types at the start of line 2 in CodeMirror.
  await editor.click();
  await page.keyboard.press("Meta+ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  const typeAlice = async () => {
    const text = guests[0].client.peer.text;
    for (let index = 0; index < ALICE_LINE.length; index += 1) {
      text.insert(index, ALICE_LINE[index]);
      await delay(8);
    }
  };
  const typeBob = async () => {
    const text = guests[1].client.peer.text;
    const at = text.toString().indexOf(BOB_DELETES);
    assert.ok(at > 0, "Bob finds the caption phrase");
    text.delete(at, BOB_DELETES.length);
    for (const ch of BOB_LINE) {
      text.insert(text.length, ch);
      await delay(8);
    }
  };
  const started = Date.now();
  await Promise.all([typeAlice(), typeBob(), page.keyboard.type(HOST_TEXT, { delay: 12 })]);
  const converged = await waitFor(async () => {
    const value = await texts();
    return same(value) && value.host.includes(HOST_TEXT) && value.host.endsWith(BOB_LINE) && value.host.startsWith(ALICE_LINE) ? value : false;
  }, "host and both guests to converge", 30_000);
  const expected = ALICE_LINE + original.replace("Table~", `${HOST_TEXT}Table~`).replace(BOB_DELETES, "") + BOB_LINE;
  assert.equal(converged.host, expected, "the converged text is exactly the three authors' edits on the original");
  report.convergence = { ms: Date.now() - started, length: converged.host.length, sha256: sha256(converged.host) };
  check(`host CodeMirror, Alice and Bob converged on identical text (${converged.host.length} characters, the exact union of the three edits)`);
  await page.screenshot({ path: join(output, "editor-converged.png") });

  await page.getByTestId("file-editor-save").click();
  await page.getByTestId("file-editor-status").filter({ hasText: /Saved\./u }).first().waitFor();
  const saved = await readFile(join(fixture.workspace, FILE));
  assert.equal(saved.toString("utf8"), expected, "the saved file holds the converged text");
  report.savedSha256 = sha256(saved);
  check(`the host saved the converged section; disk sha256 ${report.savedSha256.slice(0, 12)}… equals the replicas`);

  for (const guest of guests) {
    guest.loop.abort();
    guest.client.destroy();
  }
  await page.getByTestId("collab-bar").getByRole("button", { name: "Stop sharing", exact: true }).click();
  await page.getByTestId("collab-bar").waitFor({ state: "hidden" });
  const child = app.process();
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "clean Electron exit", 30_000);
  assert.equal(child.exitCode, 0);
  pid = undefined;
  assert.deepEqual(report.pageErrors, []);
  check("the host stopped sharing and Electron exited 0 without page errors");

  // The built CLI on the converged paper.
  const hashesConverged = await sourceHashes();
  const changed = Object.keys(hashesBefore).filter((path) => hashesBefore[path] !== hashesConverged[path]);
  assert.deepEqual(changed, [FILE], "co-editing changed only the co-edited section");
  const built = await paper("build-converged", "build", "--json");
  assert.equal(built.code, 1);
  const log = JSON.parse(built.stdout);
  const errors = log.diagnostics.filter((item) => item.severity === "error");
  report.convergedErrors = errors.map((item) => item.id);
  assert.deepEqual(
    errors.map((item) => [item.code, item.file, item.line, item.suggestions?.[0]]),
    [
      ["undefined-citation", FILE, 1, "kaplan2020scaling"],
      ["undefined-reference", FILE, 3, "fig:accuracy"],
      ["undefined-citation", FILE, 4, "hoffmann2022training"],
      ["undefined-reference", FILE, 29, "tab:results"],
    ].sort((a, b) => a[2] - b[2]),
  );
  assert.equal(log.files.find((item) => item.path === FILE)?.sha256, report.savedSha256, "the compile log hashes the saved bytes");
  check(`paper build on the converged file: 4 errors at the co-authors' lines (Alice's citation on line 1, Bob's reference on line 29, both fixture errors moved to lines 3 and 4)`);

  const comments = JSON.parse((await paper("comment-list-converged", "comment", "list", "--all", "--json")).stdout);
  assert.deepEqual(comments.map((item) => [item.file, item.line, item.anchorState]), [
    [FILE, 3, "moved"],
    [FILE, 22, "orphaned"],
    ["sections/method.tex", 2, "anchored"],
  ]);
  check("comments on the converged file: the results comment moved to line 3, Bob's deleted phrase orphaned its comment, method.tex stayed anchored");

  // Repair each error as one backed-up single-span edit, re-reading ids after every repair.
  let current = saved;
  const repairs = [];
  for (let round = 1; round <= 4; round += 1) {
    const state = JSON.parse((await paper(`build-before-repair-${round}`, "build", "--json")).stdout);
    const target = state.diagnostics.find((item) => item.severity === "error");
    assert.ok(target, `an error remains for repair ${round}`);
    const repaired = await paper(`repair-${round}`, "repair", target.id, "--apply", "--json");
    assert.equal(repaired.code, 0, repaired.stderr);
    const result = JSON.parse(repaired.stdout);
    const after = await readFile(join(fixture.workspace, FILE));
    assert.equal(result.sourceSha256Before, sha256(current));
    assert.equal(result.sourceSha256After, sha256(after));
    const from = Buffer.from(result.from);
    const to = Buffer.from(result.to);
    assert.equal(target.span.text, result.from);
    const at = Buffer.byteLength(current.toString("utf8").slice(0, target.span.start));
    assert.ok(current.subarray(at, at + from.length).equals(from), "the diagnostic's span holds the old key");
    assert.ok(after.equals(Buffer.concat([current.subarray(0, at), to, current.subarray(at + from.length)])), "only the diagnostic's span changed");
    repairs.push({ id: target.id, from: result.from, to: result.to });
    current = after;
  }
  const backupList = await backups();
  assert.equal(backupList.length, 4);
  assert.ok(backupList[0].bytes.equals(saved), "the first backup is the converged file as saved by the host");
  report.repairs = repairs;
  report.backupSha256 = backupList.map((item) => sha256(item.bytes));
  check(`four single-span repairs applied (${repairs.map((item) => `${item.from}→${item.to}`).join(", ")}); the first backup is byte-identical to the converged save`);

  const final = await paper("check-final", "check");
  assert.equal(final.code, 0, final.stdout + final.stderr);
  assert.match(final.stdout, / 0 errors,/u);
  const finalText = current.toString("utf8");
  assert.ok(finalText.startsWith("Alice adds context from~\\cite{kaplan2020scaling}.\n"), "Alice's line is kept, with the repaired key");
  assert.ok(finalText.endsWith("Bob: the exponents are in Table~\\ref{tab:results}.\n"), "Bob's line is kept, with the repaired label");
  assert.ok(finalText.includes(`${HOST_TEXT}Table~`), "the host's words are kept");
  const hashesFinal = await sourceHashes();
  assert.deepEqual(Object.keys(hashesFinal).filter((path) => hashesConverged[path] !== hashesFinal[path]), [FILE]);
  const commentsFinal = JSON.parse((await paper("comment-list-final", "comment", "list", "--all", "--json")).stdout);
  assert.deepEqual(commentsFinal.map((item) => [item.line, item.anchorState]), [
    [3, "moved"],
    [22, "orphaned"],
    [2, "anchored"],
  ]);
  check("paper check exits 0 with 0 errors; every author's words are kept; comment anchors are unchanged by the repairs");

  await writeFile(join(output, "results-converged.tex"), saved);
  await writeFile(join(output, "results-final.tex"), current);
  report.sourceHashes = { before: hashesBefore, converged: hashesConverged, final: hashesFinal };
  report.passed = true;
} catch (error) {
  report.failure = (error.stack ?? String(error)).replaceAll(fixture.home, "$HOME");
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
  await writeFile(join(output, "app.log"), logs.join("").replaceAll(fixture.home, "$HOME"));
  console.log("Paper collab receipt:", join(output, "receipt.json"));
}
if (!report.passed) process.exitCode = 1;
