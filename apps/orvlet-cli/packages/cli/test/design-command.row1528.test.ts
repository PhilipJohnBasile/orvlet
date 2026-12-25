// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/design-command.row1528.test.ts
// `orvlet design` (specs/design-round-trip-row-1528.md, "Product surface"; ledger row 1528): the
// shipped light-command dispatch reaches the design round trip, and export → edit → revise →
// review → apply changes exactly the edited values in a real file on disk.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { runLightCommand } from "../src/light-commands.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

const SOURCE = [
  "<!doctype html>",
  "<html><body>",
  '<main id="page" style="display: block; padding: 8px">',
  '<h1 id="headline" style="color: red">Old headline</h1>',
  '<p id="lede">First paragraph.</p>',
  '<div id="card"><span id="card-label">Card</span></div>',
  "</main>",
  "</body></html>",
  "",
].join("\n");

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-design-cli-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function orvlet(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => (out += String(chunk)));
  stderr.on("data", (chunk) => (err += String(chunk)));
  const code = await runLightCommand({
    argv,
    stdin: new PassThrough(),
    stdout,
    stderr,
    env: {},
    cwd: () => dir,
    version: "test",
  });
  return { code, stdout: out, stderr: err };
}

test("orvlet design is a light command", () => {
  assert.equal(isLightCommandInvocation(["design", "export", "x.html"]), true);
});

test("export, edit the document, revise, review and apply change exactly the edited values", async () => {
  const sourcePath = join(dir, "ui", "prototype.html");
  await (await import("node:fs/promises")).mkdir(join(dir, "ui"), { recursive: true });
  await writeFile(sourcePath, SOURCE);

  const exported = await orvlet("design", "export", "ui/prototype.html", "--json");
  assert.equal(exported.code, 0, exported.stderr);
  const exportResult = JSON.parse(exported.stdout) as { documentPath: string; elements: string[] };
  assert.equal(exportResult.documentPath, join(dir, "ui", "prototype.design.json"));
  assert.deepEqual(exportResult.elements, ["page", "headline", "lede", "card", "card-label"]);
  const document = JSON.parse(await readFile(exportResult.documentPath, "utf8")) as {
    sourcePath: string;
    elements: Array<{ id: string; text: string; style: Array<{ property: string; value: string }> }>;
  };
  assert.equal(document.sourcePath, "prototype.html");

  // A second export refuses to overwrite the document.
  const again = await orvlet("design", "export", "ui/prototype.html");
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already exists/u);

  // The user edits the document in an editor: headline text and color, lede gains a margin,
  // page loses its padding.
  const edit = (id: string) => document.elements.find((element) => element.id === id)!;
  edit("headline").text = "New headline";
  edit("headline").style = [{ property: "color", value: "blue" }];
  edit("lede").style.push({ property: "margin-top", value: "12px" });
  edit("page").style = edit("page").style.filter((entry) => entry.property !== "padding");
  await writeFile(exportResult.documentPath, JSON.stringify(document, null, 2));

  const revised = await orvlet("design", "revise", "ui/prototype.design.json");
  assert.equal(revised.code, 0, revised.stderr);
  assert.match(revised.stdout, /#headline text: "Old headline" -> "New headline"/u);
  assert.match(revised.stdout, /#headline style color: "red" -> "blue"/u);
  assert.match(revised.stdout, /#lede style margin-top: null -> "12px"/u);
  assert.match(revised.stdout, /#page style padding: "8px" -> null/u);
  assert.match(revised.stdout, /- <h1 id="headline" style="color: red">Old headline<\/h1>/u);
  assert.match(revised.stdout, /\+ <h1 id="headline" style="color: blue">New headline<\/h1>/u);
  const revisionPath = join(dir, "ui", "prototype.revision.json");
  // Revising wrote the revision file and left the source untouched.
  assert.equal(await readFile(sourcePath, "utf8"), SOURCE);

  const reviewed = await orvlet("design", "review", "ui/prototype.revision.json", "--json");
  assert.equal(reviewed.code, 0, reviewed.stderr);
  const review = JSON.parse(reviewed.stdout) as { review: unknown[]; preview: string[] };
  assert.equal(review.review.length, 4);
  assert.equal(await readFile(sourcePath, "utf8"), SOURCE);

  const applied = await orvlet("design", "apply", revisionPath, "--json");
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual((JSON.parse(applied.stdout) as { applied: string[] }).applied, ["page", "headline", "lede"]);
  const next = await readFile(sourcePath, "utf8");
  const expected = SOURCE.replace('<main id="page" style="display: block; padding: 8px">', '<main id="page" style="display: block">')
    .replace('<h1 id="headline" style="color: red">Old headline</h1>', '<h1 id="headline" style="color: blue">New headline</h1>')
    .replace('<p id="lede">First paragraph.</p>', '<p id="lede" style="margin-top: 12px">First paragraph.</p>');
  assert.equal(next, expected, "exactly the edited values changed");

  // Applying the same revision again is refused: its base no longer matches the source.
  const stale = await orvlet("design", "apply", revisionPath);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /changed since this design revision was made/u);
  assert.equal(await readFile(sourcePath, "utf8"), expected);

  // Fixed point: a fresh export of the applied source holds the edited values with the same ids.
  const reexport = await orvlet("design", "export", "ui/prototype.html", "--out", "ui/after.design.json", "--json");
  assert.equal(reexport.code, 0, reexport.stderr);
  const after = JSON.parse(await readFile(join(dir, "ui", "after.design.json"), "utf8")) as typeof document;
  assert.deepEqual(after.elements.map((element) => element.id), document.elements.map((element) => element.id));
  assert.equal(after.elements.find((element) => element.id === "headline")!.text, "New headline");
});

test("a source edited after export is refused at revise; structural edits are refused", async () => {
  const sourcePath = join(dir, "card.html");
  await writeFile(sourcePath, '<section id="s"><h2 id="t">Title</h2><p id="b">Body</p></section>\n');
  assert.equal((await orvlet("design", "export", "card.html")).code, 0);
  const docPath = join(dir, "card.design.json");
  const document = JSON.parse(await readFile(docPath, "utf8")) as { elements: Array<{ id: string; text: string }> };

  document.elements.pop();
  await writeFile(docPath, JSON.stringify(document));
  const removed = await orvlet("design", "revise", "card.design.json");
  assert.equal(removed.code, 1);
  assert.match(removed.stderr, /cannot be added, removed or reordered.*missing: #b/u);

  assert.equal((await orvlet("design", "export", "card.html", "--overwrite")).code, 0);
  const fresh = JSON.parse(await readFile(docPath, "utf8")) as typeof document;
  fresh.elements.find((element) => element.id === "t")!.text = "Changed";
  await writeFile(docPath, JSON.stringify(fresh));
  await writeFile(sourcePath, '<section id="s"><h2 id="t">Title</h2><p id="b">Edited meanwhile</p></section>\n');
  const stale = await orvlet("design", "revise", "card.design.json");
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /source changed since this design document was exported/u);
  assert.equal(await readFile(sourcePath, "utf8"), '<section id="s"><h2 id="t">Title</h2><p id="b">Edited meanwhile</p></section>\n');
});
