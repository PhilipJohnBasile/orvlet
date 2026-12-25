// specs/terminal-workbench.md ("Tab groups, notes and archives", row 2493): pure stores.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createTerminalTabGroup,
  deleteTerminalTabGroup,
  forgetTerminalSessionExtras,
  getTerminalTabExtras,
  renameTerminalTabGroup,
  setTerminalSessionNote,
  setTerminalTabGroupCollapsed,
} from "../src/terminal/terminalTabExtras.js";
import {
  TERMINAL_ARCHIVE_MAX_PER_WORKSPACE,
  deleteTerminalArchive,
  listTerminalArchives,
  saveTerminalArchive,
  terminalArchivePrelude,
} from "../src/terminal/terminalArchives.js";

class MemoryStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  clear(): void {
    this.data.clear();
  }
}
(globalThis as { localStorage?: Storage }).localStorage = new MemoryStorage() as unknown as Storage;

const key = `/tmp/group-test-${process.pid}`;
const otherKey = `${key}-other`;

test("a group takes its tabs from any old group; collapse, rename and delete work", () => {
  createTerminalTabGroup(key, "Servers", ["a", "b"]);
  createTerminalTabGroup(key, "Builds", ["b", "c"]);
  let extras = getTerminalTabExtras(key);
  assert.deepEqual(extras.groups.map((group) => [group.name, group.sessionIds]), [
    ["Servers", ["a"]],
    ["Builds", ["b", "c"]],
  ]);
  const builds = extras.groups[1]!;
  setTerminalTabGroupCollapsed(key, builds.id, true);
  renameTerminalTabGroup(key, builds.id, "CI");
  extras = getTerminalTabExtras(key);
  assert.equal(extras.groups[1]!.name, "CI");
  assert.equal(extras.groups[1]!.collapsed, true);
  deleteTerminalTabGroup(key, builds.id);
  assert.deepEqual(getTerminalTabExtras(key).groups.map((group) => group.name), ["Servers"]);
  assert.deepEqual(getTerminalTabExtras(otherKey).groups, [], "groups are per workspace");
});

test("a session note is stored, replaced and removed with the session", () => {
  setTerminalSessionNote(key, "a", "  watch the build  ");
  assert.equal(getTerminalTabExtras(key).notes.a, "  watch the build  ");
  setTerminalSessionNote(key, "a", "new note");
  assert.equal(getTerminalTabExtras(key).notes.a, "new note");
  forgetTerminalSessionExtras(key, "a");
  assert.equal(getTerminalTabExtras(key).notes.a, undefined);
  assert.deepEqual(getTerminalTabExtras(key).groups, [], "the last tab leaves its group");
});

test("archives keep the note, scrollback and title, reopen text and delete", () => {
  const archive = saveTerminalArchive({
    workspaceKey: key,
    title: "project 2",
    cwd: "/tmp/project",
    note: "ssh session",
    scrollback: "one\ntwo\nthree",
    now: 1_700_000_000_000,
  });
  const listed = listTerminalArchives(key);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.note, "ssh session");
  const prelude = terminalArchivePrelude(archive, 1_700_000_060_000);
  assert.match(prelude, /Archived session "project 2"/u);
  assert.match(prelude, /closed 1 min ago/u);
  assert.match(prelude, /one\ntwo\nthree/u);
  assert.match(prelude, /new shell below/u);
  deleteTerminalArchive(key, archive.id);
  assert.deepEqual(listTerminalArchives(key), []);
});

test("archives are capped per workspace and long scrollback is trimmed", () => {
  for (let index = 0; index < TERMINAL_ARCHIVE_MAX_PER_WORKSPACE + 3; index += 1) {
    saveTerminalArchive({
      workspaceKey: otherKey,
      title: `tab ${index}`,
      cwd: "/tmp",
      scrollback: `${index}`,
      now: index,
    });
  }
  const listed = listTerminalArchives(otherKey);
  assert.equal(listed.length, TERMINAL_ARCHIVE_MAX_PER_WORKSPACE);
  assert.equal(listed[0]!.title, `tab ${TERMINAL_ARCHIVE_MAX_PER_WORKSPACE + 2}`);
  const long = saveTerminalArchive({ workspaceKey: otherKey, title: "long", cwd: "/tmp", scrollback: "x".repeat(200_000), now: 1 });
  assert.ok(long.scrollback.length <= 120_000);
});
