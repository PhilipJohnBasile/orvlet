// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-vim-text-objects.row1942.test.ts
// Row 1942 (specs/tui.md, "Keymap and Vim mode"): text objects, change motions (cw, c$, cc),
// R replace mode, / and ? search, u and Ctrl+R undo-redo and . repeat in the composer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { INITIAL_TUI_VIM_STATE, tuiVimHandleKey, type TuiVimState } from "../src/app-vim.ts";
import { textObjectRange } from "../src/app-vim-text.ts";

const key = (name: string, mods: Partial<{ ctrl: boolean; shift: boolean }> = {}) => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  ...mods,
});

/** Keys are single characters, or Esc, BS, Enter and C-r. */
function run(keys: string[], text: string, cursor: number, mode: TuiVimState["mode"] = "normal") {
  let state: TuiVimState = { ...INITIAL_TUI_VIM_STATE, mode };
  let current = { text, cursor };
  let message: string | undefined;
  for (const name of keys) {
    const pressed =
      name === "Esc"
        ? key("escape")
        : name === "BS"
          ? key("backspace")
          : name === "Enter"
            ? key("return")
            : name === "C-r"
              ? key("r", { ctrl: true })
              : { ...key(name.toLowerCase(), { shift: name !== name.toLowerCase() }), sequence: name };
    const result = tuiVimHandleKey(state, current, pressed);
    state = result.state;
    message = result.message ?? message;
    if (!result.consumed && state.mode === "insert" && (name.length === 1 || name === "BS")) {
      const at = result.cursor;
      current =
        name === "BS"
          ? { text: result.text.slice(0, Math.max(0, at - 1)) + result.text.slice(at), cursor: Math.max(0, at - 1) }
          : { text: result.text.slice(0, at) + name + result.text.slice(at), cursor: at + 1 };
      continue;
    }
    current = { text: result.text, cursor: result.cursor };
  }
  return { ...current, state, message };
}

test("text objects: word, WORD, quotes and brackets", () => {
  assert.equal(run(["d", "i", "w"], "one two three", 5).text, "one  three");
  assert.equal(run(["d", "a", "w"], "one two three", 5).text, "one three");
  assert.equal(run(["d", "a", "w"], "one two", 5).text, "one");
  assert.equal(run(["d", "i", "W"], "x foo-bar y", 4).text, "x  y");
  assert.equal(run(["d", "a", "W"], "x foo-bar y", 4).text, "x y");
  assert.equal(run(["d", "i", '"'], 'say "hello world" now', 8).text, 'say "" now');
  assert.equal(run(["d", "a", '"'], 'say "hello world" now', 8).text, "say now");
  assert.equal(run(["d", "i", "'"], "a 'b c' d", 4).text, "a '' d");
  assert.equal(run(["d", "i", "("], "f(a, (b), c)", 3).text, "f()");
  assert.equal(run(["d", "i", "("], "f(a, (b), c)", 6).text, "f(a, (), c)");
  assert.equal(run(["d", "a", "("], "f(a, (b), c)", 6).text, "f(a, , c)");
  assert.equal(run(["d", "i", "b"], "f(x)", 2).text, "f()");
  assert.equal(run(["d", "i", "{"], "a { b } c", 4).text, "a {} c");
  assert.equal(run(["d", "i", "["], "a [1, 2] b", 0).text, "a [1, 2] b", "no enclosing bracket: unchanged");
  assert.equal(run(["d", "i", "["], "a [1, 2] b", 4).text, "a [] b");
  assert.equal(run(["d", "i", "<"], "x <tag> y", 4).text, "x <> y");
});

test("text objects: a quote object looks ahead on the line and an unmatched one does nothing", () => {
  assert.equal(run(["d", "i", '"'], 'go "ab" end', 0).text, 'go "" end');
  assert.equal(run(["d", "i", '"'], 'no quotes here', 3).text, "no quotes here");
  assert.deepEqual(textObjectRange("a b", 0, "i", "w"), [0, 1]);
  assert.equal(textObjectRange("", 0, "i", "w"), undefined);
});

test("text objects: change keeps the register, enters insert mode and repeats with a dot", () => {
  const changed = run(["c", "i", "w", "n", "e", "w", "Esc"], "one two three", 4);
  assert.equal(changed.text, "one new three");
  assert.equal(changed.state.mode, "normal");
  const registered = run(["d", "i", "w", "p"], "ab cd", 0);
  assert.equal(registered.text, " abcd");
  const quoted = run(["c", "i", '"', "X", "Esc"], 'a "b" c', 3);
  assert.equal(quoted.text, 'a "X" c');
  const repeated = run(["c", "i", "w", "Z", "Esc", "w", "."], "aa bb cc", 0);
  assert.equal(repeated.text, "Z Z cc");
  const undone = run(["d", "i", "w", "u"], "keep me", 0);
  assert.equal(undone.text, "keep me");
});

test("change motions, replace mode, search, undo-redo and dot repeat still work", () => {
  assert.equal(run(["c", "w", "X", "Esc"], "one two", 0).text, "X two");
  assert.equal(run(["c", "$", "Y", "Esc"], "one two", 4).text, "one Y");
  assert.equal(run(["c", "c", "N", "Esc"], "a\nbcd\ne", 3).text, "a\nN\ne");
  assert.equal(run(["R", "x", "y", "Esc"], "abcd", 1).text, "axyd");
  assert.equal(run(["/", "c", "Enter"], "ab cd", 0).cursor, 3);
  assert.equal(run(["?", "a", "Enter"], "ab ab", 4).cursor, 3);
  assert.equal(run(["x", "u"], "abc", 0).text, "abc");
  assert.equal(run(["x", "u", "C-r"], "abc", 0).text, "bc");
  assert.equal(run(["x", "."], "abcd", 0).text, "cd");
});

// Row 2477: % jumps to the matching bracket; d% and c% operate through it.
test("percent jumps to the matching bracket and works as an operator motion", () => {
  assert.equal(run(["%"], "f(a, (b), c) x", 1).cursor, 11);
  assert.equal(run(["%"], "f(a, (b), c) x", 11).cursor, 1);
  assert.equal(run(["%"], "f(a, (b), c) x", 0).cursor, 11, "scans forward to the first bracket on the line");
  assert.equal(run(["%"], "f(a, (b), c) x", 6).cursor, 5, "from b the first bracket is the close paren");
  assert.equal(run(["%"], "no brackets", 3).cursor, 3);
  assert.equal(run(["%"], "((unclosed", 0).cursor, 0);
  assert.equal(run(["d", "%"], "f(a, (b), c) x", 1).text, "f x");
  assert.equal(run(["c", "%", "z"], "f(a) x", 1).text, "fz x");
  assert.equal(run(["d", "%"], "a {b} c", 4).text, "a  c");
});
