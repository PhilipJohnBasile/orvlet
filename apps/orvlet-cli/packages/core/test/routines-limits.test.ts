// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/routines-limits.test.ts
// Limits and edge rules of the browser-cell classifier (specs/routines.md, "Browser cells"): size
// and nesting caps, fail-closed classification, linear output, JSX text, declared names, selector
// consistency and the added credential key words.
import assert from "node:assert/strict";
import test from "node:test";
import { classifyLiterals, MAX_CLASSIFIED_CELL_CHARS, MAX_CLASSIFIED_NESTING } from "../src/tool/handlers/routine-literals.ts";

const UNREADABLE = "/* withheld: the recorder could not read this cell safely */";

test("oversized, deeply nested and very long chained cells are withheld whole, never thrown", () => {
  const big = "await page.click('#a');\n".repeat(Math.ceil((MAX_CLASSIFIED_CELL_CHARS + 1) / 24));
  assert.equal(classifyLiterals(big).code, UNREADABLE);
  const deep = `${"(".repeat(1000)}'hunter2'${")".repeat(1000)}`;
  assert.equal(classifyLiterals(deep).code, UNREADABLE);
  // At the nesting cap the cell is still parsed and classified; one level deeper it is withheld.
  const atCap = `x = ${"(".repeat(MAX_CLASSIFIED_NESTING)}'hunter2'${")".repeat(MAX_CLASSIFIED_NESTING)}`;
  assert.equal(classifyLiterals(atCap).code, `x = ${"(".repeat(MAX_CLASSIFIED_NESTING)}"[withheld]"${")".repeat(MAX_CLASSIFIED_NESTING)}`);
  assert.equal(classifyLiterals(`x = (${atCap.slice(4)})`).code, UNREADABLE);
  // 5,000-term chains: classified or withheld, but never an exception and never the value.
  for (const chain of [`el.value = ${Array.from({ length: 5000 }, () => "'4'").join(" + ")};`, `ok = ${Array.from({ length: 5000 }, () => "a").join(" && ")} && '4821';`]) {
    const result = classifyLiterals(chain);
    assert.doesNotMatch(result.code, /'4'|4821/u);
    assert.ok(result.withheld > 0);
  }
});

test("the saved code is built in linear time", () => {
  const cell = "await page.click('#a'); // note\nel.value = 'x';\n".repeat(Math.floor((MAX_CLASSIFIED_CELL_CHARS - 1) / 48));
  const started = performance.now();
  const result = classifyLiterals(cell);
  const elapsed = performance.now() - started;
  assert.notEqual(result.code, UNREADABLE);
  assert.doesNotMatch(result.code, /note|'x'/u);
  assert.ok(elapsed < 5_000, `a cell of ${cell.length} characters took ${Math.round(elapsed)} ms`);
  // Past the cap a cell is withheld without being parsed at all.
  const huge = "x".repeat(5 * 1024 * 1024);
  const quick = performance.now();
  assert.equal(classifyLiterals(huge).code, UNREADABLE);
  assert.ok(performance.now() - quick < 1_000);
});

test("JSX text and other unclassified text nodes withhold the cell", () => {
  assert.equal(classifyLiterals("const el = <div>hunter2</div>;").code, UNREADABLE);
  assert.equal(classifyLiterals("render(<b>4821</b>)").code, UNREADABLE);
});

test("names the cell defines by element access or defineProperty are not the real timing APIs", () => {
  assert.doesNotMatch(classifyLiterals("page['waitForTimeout'] = (v) => v; el.value = await page.waitForTimeout(4821);").code, /4821/u);
  assert.doesNotMatch(classifyLiterals("Object.defineProperty(globalThis, 'setTimeout', { value: (f, v) => f(v) }); setTimeout((v) => { el.value = v; }, 4821);").code, /4821/u);
  assert.equal(classifyLiterals("await page.waitForTimeout(500);").code, "await page.waitForTimeout(500);", "the real API keeps its timing");
});

test("selectors: names and email addresses are withheld like text selectors; form field names stay", () => {
  for (const selector of ['[aria-label="Pay now"]', 'role=button[name="Submit"]', "internal:role=button", 'text="Continue"', "ada@example.com", 'input[title="Card"]', '[placeholder="Card"]', 'img[alt="Photo"]']) {
    assert.equal(classifyLiterals(`await page.click(${JSON.stringify(selector)});`).code, 'await page.click("[withheld]");', selector);
  }
  assert.equal(classifyLiterals("await page.getByText('ada@example.com').click();").code, 'await page.getByText("[withheld]").click();');
  assert.equal(classifyLiterals("await page.fill('input[name=\"email\"]', v);").code, 'await page.fill("[withheld]", v);', "fill is not a selector call");
  assert.equal(classifyLiterals("await page.click('input[name=\"email\"]');").code, "await page.click('input[name=\"email\"]');");
});

test("added credential key words and grouped digits are redacted in navigation URLs", () => {
  for (const key of ["bearer", "cookie", "seed", "mnemonic", "answer", "phrase", "private", "unlock", "state", "nonce", "SAMLResponse", "privateKey", "seedPhrase"]) {
    assert.equal(
      classifyLiterals(`await page.goto('https://example.com/cb?${key}=abc&page=2');`).code,
      `await page.goto('https://example.com/cb?${key}=[redacted]&page=2');`,
      key,
    );
  }
  assert.equal(classifyLiterals("await page.goto('https://example.com/?q=12+34+56+78');").code, "await page.goto('https://example.com/?q=[redacted]');");
  assert.equal(classifyLiterals("await page.goto('https://example.com/?q=12%2034-56');").code, "await page.goto('https://example.com/?q=[redacted]');");
  assert.equal(classifyLiterals("await page.goto('https://example.com/?page=2&sort=asc');").code, "await page.goto('https://example.com/?page=2&sort=asc');");
});

test("timing numbers: only page, frame or tab receivers and the global setTimeout, and never with a rebinding form", () => {
  for (const kept of ["await page.waitForTimeout(500);", "await frame.waitForTimeout(500);", "await tab.waitForTimeout(500);", "setTimeout(done, 500);"]) {
    assert.equal(classifyLiterals(kept).code, kept, kept);
  }
  const withheld = [
    "await obj.waitForTimeout(4821);",
    "const page = { waitForTimeout: (v) => v }; await page.waitForTimeout(4821);",
    "page.waitForTimeout &&= (v) => v; await page.waitForTimeout(4821);",
    "page.waitForTimeout ||= (v) => v; await page.waitForTimeout(4821);",
    "globalThis.setTimeout ??= f; setTimeout(g, 4821);",
    "Reflect.set(page, 'waitForTimeout', (v) => v); await page.waitForTimeout(4821);",
    "({ setTimeout } = other); setTimeout(g, 4821);",
    "[page] = [fake]; await page.waitForTimeout(4821);",
    "Object.assign(page, { waitForTimeout: (v) => v }); await page.waitForTimeout(4821);",
    "Object.setPrototypeOf(page, fake); await page.waitForTimeout(4821);",
    "with (fake) { setTimeout(g, 4821); }",
  ];
  for (const cell of withheld) {
    const result = classifyLiterals(cell);
    assert.doesNotMatch(result.code, /4821/u, cell);
  }
});

test("selectors: quoted text, >> text, internal:label, names and emails are withheld", () => {
  for (const selector of ['"Continue"', "'Continue'", '#form >> "Pay"', 'internal:label="Card"', "id=Ada-Lovelace", 'data-testid="Ada Lovelace"', '[data-owner="Ada Lovelace"]']) {
    assert.equal(classifyLiterals(`await page.click(${JSON.stringify(selector)});`).code, 'await page.click("[withheld]");', selector);
  }
  assert.equal(classifyLiterals("await page.getByText('Ada Lovelace').click();").code, 'await page.getByText("[withheld]").click();');
  assert.equal(classifyLiterals("await page.getByLabel('ada@example.com').click();").code, 'await page.getByLabel("[withheld]").click();');
  assert.equal(classifyLiterals("await page.getByText('Submit').click();").code, "await page.getByText('Submit').click();");
  assert.equal(classifyLiterals("await page.click('#submit');").code, "await page.click('#submit');");
});

test("grouped digits with , _ and / separators are redacted", () => {
  for (const value of ["12,34", "12_34", "12/34", "1,2,3,4"]) {
    assert.equal(classifyLiterals(`await page.goto('https://example.com/?q=${value}');`).code, "await page.goto('https://example.com/?q=[redacted]');", value);
  }
});
