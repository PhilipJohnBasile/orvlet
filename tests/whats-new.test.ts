// Run with: pnpm exec tsx --test tests/whats-new.test.ts
// specs/whats-new.md: the bundled release notes are parsed into version sections, the installed
// version's section is chosen (or the newest, marked as not matching), the bundled file has a
// section for this version, missing or oversized files are reported, and nothing reports an update
// check. No network is involved.
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseReleaseNotes, selectReleaseNotes, whatsNewInfoSchema } from "../packages/shared/src/whats-new.ts";
import { readWhatsNew, resolveReleaseNotesPath } from "../packages/desktop/src/main/whatsNew.ts";

const BUNDLED = join(import.meta.dirname, "..", "packages", "desktop", "release-notes", "RELEASE-NOTES.md");
const SAMPLE = `<!-- comment with ## 9.9.9 inside is ignored -->
# Orvlet release notes

## 2.0.0

### New
- Two

## v1.5.0
- One and a half

# Older history
## 0.1.0
- ignored after a first-level heading? no: a new versioned part starts
`;

test("sections are split by version headings; comments are ignored", () => {
  const sections = parseReleaseNotes(SAMPLE);
  assert.deepEqual(
    sections.map((section) => section.version),
    ["2.0.0", "1.5.0", "0.1.0"],
  );
  assert.equal(sections[0]!.markdown, "### New\n- Two");
  assert.equal(sections[1]!.markdown, "- One and a half");
});

test("the installed version's notes are chosen; otherwise the newest, marked", () => {
  assert.deepEqual(selectReleaseNotes(SAMPLE, "1.5.0"), {
    version: "1.5.0",
    markdown: "- One and a half",
    matchesInstalledVersion: true,
  });
  assert.equal(selectReleaseNotes(SAMPLE, "v2.0.0")?.matchesInstalledVersion, true);
  // 4-part calendar build version matches its 3-part day heading cleanly.
  const calNotes = "# Notes\n\n## 2026.11.18\n- Calendar day release\n";
  assert.deepEqual(selectReleaseNotes(calNotes, "2026.11.18.13"), {
    version: "2026.11.18",
    markdown: "- Calendar day release",
    matchesInstalledVersion: true,
  });
  const other = selectReleaseNotes(SAMPLE, "3.0.0");
  assert.equal(other?.version, "2.0.0");
  assert.equal(other?.matchesInstalledVersion, false);
  assert.equal(selectReleaseNotes("# nothing here", "1.0.0"), null);
});

test("the bundled notes have a section for the version in package.json", async () => {
  const manifest = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8")) as {
    version: string;
    orvletReleaseVersion?: string;
  };
  const version = manifest.orvletReleaseVersion ?? manifest.version;
  const info = await readWhatsNew({ version, commit: "abc123def4567890", electronVersion: "40.0.0" }, BUNDLED);
  assert.equal(whatsNewInfoSchema.safeParse(info).success, true);
  assert.equal(info.notes?.version, manifest.version);
  assert.equal(info.notes?.matchesInstalledVersion, true);
  assert.match(info.notes?.markdown ?? "", /built from the public source/u);
  const previous = (await readWhatsNew({ version: "2026.12.22.1" }, BUNDLED)).notes?.markdown ?? "";
  assert.match(previous, /Annotated image attachments/u);
  assert.match(previous, /Pure CSS streaming text/u);
  assert.match(previous, /spawn-helper/u);
  assert.match((await readWhatsNew({ version: "2026.12.16.6" }, BUNDLED)).notes?.markdown ?? "", /Forked conversations/u);
  assert.match((await readWhatsNew({ version: "2026.12.16.6" }, BUNDLED)).notes?.markdown ?? "", /signature before showing a new release/u);
  assert.match((await readWhatsNew({ version: "2026.12.14.8" }, BUNDLED)).notes?.markdown ?? "", /File previews/u);
  assert.match((await readWhatsNew({ version: "2026.12.13.1" }, BUNDLED)).notes?.markdown ?? "", /Find in a conversation/u);
  assert.match((await readWhatsNew({ version: "2026.11.18" }, BUNDLED)).notes?.markdown ?? "", /Project folders/u);
  assert.equal(info.updates, "none");
  assert.equal(info.commit, "abc123def4567890");
});

test("a missing, empty or oversized file is reported instead of shown; unknown build facts are left out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-whats-new-"));
  try {
    const missing = await readWhatsNew({ version: "1.0.0", commit: "unknown" }, join(dir, "none.md"));
    assert.equal(missing.notes, null);
    assert.match(missing.notesProblem ?? "", /no release notes file/u);
    assert.equal(missing.commit, undefined);
    await writeFile(join(dir, "empty.md"), "# Nothing");
    assert.match((await readWhatsNew({ version: "1.0.0" }, join(dir, "empty.md"))).notesProblem ?? "", /lists no versions/u);
    await writeFile(join(dir, "big.md"), `## 1.0.0\n${"x".repeat(600 * 1024)}`);
    assert.match((await readWhatsNew({ version: "1.0.0" }, join(dir, "big.md"))).notesProblem ?? "", /too large/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the notes are read from the app bundle when packaged and from the source tree otherwise", () => {
  assert.equal(
    resolveReleaseNotesPath({ isPackaged: true, resourcesPath: "/Applications/Orvlet.app/Contents/Resources", mainDirectory: "/x" }),
    join("/Applications/Orvlet.app/Contents/Resources", "release-notes", "RELEASE-NOTES.md"),
  );
  assert.equal(
    resolveReleaseNotesPath({ isPackaged: false, resourcesPath: "/r", mainDirectory: "/repo/packages/desktop/out/main" }),
    join("/repo/packages/desktop", "release-notes", "RELEASE-NOTES.md"),
  );
});
