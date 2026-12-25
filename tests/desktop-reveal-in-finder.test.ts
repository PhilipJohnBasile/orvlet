// Run with: pnpm exec tsx --test tests/desktop-reveal-in-finder.test.ts
// Reveal in Finder (row 1346): a GPU trace bundle or a file is revealed, never opened in its app;
// an ordinary folder opens, even when its name has a dot in it.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { revealsInFinder } from "../packages/desktop/src/main/desktopRevealPath.js";

test("files and package bundles are revealed; plain folders open", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-reveal-"));
  try {
    const trace = join(root, "orvlet-engine-20261010-120000.gputrace");
    await mkdir(trace);
    await writeFile(join(trace, "metadata"), "x");
    const file = join(root, "notes.txt");
    await writeFile(file, "x");
    const folder = join(root, "traces");
    await mkdir(folder);
    assert.equal(await revealsInFinder(trace), true, "a .gputrace bundle is revealed, not opened in Xcode");
    assert.equal(await revealsInFinder(file), true);
    assert.equal(await revealsInFinder(folder), false);
    assert.equal(await revealsInFinder(join(root, "missing")), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder with a dot in its name opens unless it is a real package", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-reveal-"));
  try {
    const dotted = join(root, "my.project");
    const hidden = join(root, ".orvlet");
    const versioned = join(root, "release-1.2");
    for (const folder of [dotted, hidden, versioned]) await mkdir(folder);
    assert.equal(await revealsInFinder(dotted), false, "my.project is an ordinary folder and opens");
    assert.equal(await revealsInFinder(hidden), false, ".orvlet is an ordinary folder and opens");
    assert.equal(await revealsInFinder(versioned), false);
    for (const name of ["next.js", "three.js", "tools.py", "build.bin"]) {
      const project = join(root, name);
      await mkdir(project);
      assert.equal(await revealsInFinder(project), false, name);
      assert.equal(await revealsInFinder(project, project + "\u202e"), true);
    }

    for (const suffix of ["workflow", "action", "pkg", "MPKG", "osax", "\uff57\uff4f\uff52\uff4b\uff46\uff4c\uff4f\uff57"]) {
      const bundle = join(root, "Task." + suffix);
      await mkdir(bundle);
      assert.equal(await revealsInFinder(bundle), true, suffix);
      assert.equal(await revealsInFinder(dotted, bundle), true, "the supplied name is checked too");
    }
    const app = join(root, "Tool.APP");
    await mkdir(app);
    assert.equal(await revealsInFinder(app), true, "a known package extension is revealed (any case)");

    // A bundle with an unlisted extension is recognized by its Contents/Info.plist.
    const custom = join(root, "Helper.customplugin");
    await mkdir(join(custom, "Contents"), { recursive: true });
    await writeFile(join(custom, "Contents", "Info.plist"), "<plist/>");
    assert.equal(await revealsInFinder(custom), true);
    const extensionless = join(root, "Helper");
    await mkdir(join(extensionless, "Contents"), { recursive: true });
    await writeFile(join(extensionless, "Contents", "Info.plist"), "<plist/>");
    assert.equal(await revealsInFinder(extensionless), true);
    const lookalike = join(root, "data.customplugin");
    await mkdir(lookalike);
    assert.equal(await revealsInFinder(lookalike), false, "an unlisted extension without a bundle layout opens");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
