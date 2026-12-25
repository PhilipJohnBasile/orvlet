// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/design-outline.test.ts
// specs/design-first-mode.md: outline parsing, lexical export extraction and deterministic deviations.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { detectDeviations } from "../src/design-outline/deviations.ts";
import { matchesOutlinePattern, parseJsonOutline, parseMarkdownOutline } from "../src/design-outline/outline.ts";
import { extractExports } from "../src/design-outline/symbols.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/design-outline/${name}`, import.meta.url), "utf8");
const markdown = parseMarkdownOutline(fixture("design.md"));
assert.ok(markdown.ok);
const outline = markdown.outline;
const root = "/work/project";

test("markdown outline: modules, files, actors, pinned and name-only interfaces", () => {
  const [module] = outline.modules;
  assert.equal(module!.name, "billing");
  assert.deepEqual(module!.files, ["src/billing/**", "src/billing.ts"]);
  assert.deepEqual(module!.actors, ["Invoicer", "PaymentGateway"]);
  assert.deepEqual(module!.interfaces, [
    { name: "charge", signature: "charge(amount:number):Receipt" },
    { name: "Receipt" },
    { name: "Ledger" },
  ]);
});

test("json outline parses and invalid outlines are rejected with a reason", () => {
  const json = parseJsonOutline(fixture("design.json"));
  assert.ok(json.ok);
  assert.equal(json.outline.modules[0]!.interfaces[0]!.signature, "charge(amount:number):Receipt");
  for (const bad of ["{", "{}", '{"modules":[]}', '{"modules":[{"name":"a","files":[]}]}', '{"modules":[{"name":"a","files":["x"],"interfaces":[{"signature":"f()"}]}]}']) {
    assert.equal(parseJsonOutline(bad).ok, false, bad);
  }
  assert.equal(parseMarkdownOutline("# nothing").ok, false);
});

test("file patterns: **, *, folder suffix and exact paths", () => {
  assert.ok(matchesOutlinePattern("src/billing/**", "src/billing/a/b.ts"));
  assert.ok(!matchesOutlinePattern("src/billing/*", "src/billing/a/b.ts"));
  assert.ok(matchesOutlinePattern("src/billing/", "src/billing/a/b.ts"));
  assert.ok(matchesOutlinePattern("src/billing.ts", "src/billing.ts"));
  assert.ok(!matchesOutlinePattern("src/billing.ts", "src/billingXts"));
});

test("export extraction ignores comments, strings, nested and private members", () => {
  const symbols = extractExports(`
    // export function ghost(): void {}
    const text = "export function fake() {}";
    export interface Receipt { id: string; total: number }
    export async function charge(amount: number, opts: { retry: boolean } = { retry: true }): Promise<Receipt> {
      function inner() {}
      return null as never;
    }
    export const rate: number = 3;
    export const fmt = (value: number): string => String(value);
    export type Id = string | number;
    export class Ledger extends Base {
      private secret = 1;
      #hidden = 2;
      total(): number { return 1; }
      add(entry: string): void {}
    }
    export { a as b } from "./other";
    function internal() {}
  `);
  const byName = Object.fromEntries(symbols.map((symbol) => [symbol.name, symbol.signature]));
  assert.deepEqual(Object.keys(byName).sort(), ["Id", "Ledger", "Receipt", "b", "charge", "fmt", "rate"]);
  assert.equal(byName.charge, "async charge(amount:number,opts:{retry:boolean}={retry:true}):Promise<Receipt>");
  assert.equal(byName.Receipt, "interface Receipt{id:string;total:number}");
  assert.equal(byName.rate, "rate:number");
  assert.equal(byName.fmt, "fmt=(value:number):string=>");
  assert.equal(byName.Id, "type Id=string|number");
  assert.equal(byName.Ledger, "class Ledger extends Base{total():number;add(entry:string):void}");
});

const detect = (changes: Array<{ filePath: string; before: string | null; after: string | null }>) =>
  detectDeviations({ outline, outlinePath: "design.md", workspaceRoot: root, changes });

test("a conforming change has no deviations", () => {
  assert.deepEqual(
    detect([{ filePath: `${root}/src/billing/charge.ts`, before: null, after: "export interface Receipt { id: string }\nexport function charge(amount: number): Receipt { return { id: 'a' }; }\n" }]),
    [],
  );
});

test("each deviation kind is reported from the real change", () => {
  const found = detect([
    { filePath: `${root}/src/other/util.ts`, before: null, after: "export const x = 1;\n" },
    { filePath: "design.md", before: "a", after: "b" },
    { filePath: `${root}/src/billing/charge.ts`, before: "export function charge(amount: number): Receipt { return r; }\nexport function old(): void {}\n", after: "export function charge(amount: string): Receipt { return r; }\nexport function refund(): void {}\n" },
  ]);
  assert.deepEqual(
    found.map((deviation) => `${deviation.kind}:${deviation.path}:${deviation.symbol ?? ""}`),
    [
      "file_outside_outline:src/other/util.ts:",
      "outline_edited:design.md:",
      "signature_changed:src/billing/charge.ts:charge",
      "new_public_interface:src/billing/charge.ts:refund",
      "public_interface_removed:src/billing/charge.ts:old",
    ],
  );
  assert.equal(found[2]!.expected, "charge(amount:number):Receipt");
});

test("an undeclared-signature symbol is compared with its previous signature; deletion removes interfaces", () => {
  const found = detect([
    { filePath: `${root}/src/billing.ts`, before: "export interface Receipt { id: string }", after: "export interface Receipt { id: number }" },
    { filePath: `${root}/src/billing/gone.ts`, before: "export class Ledger {}", after: null },
  ]);
  assert.deepEqual(found.map((deviation) => deviation.kind), ["signature_changed", "public_interface_removed"]);
});

test("non-source files are checked by path only", () => {
  assert.deepEqual(detect([{ filePath: `${root}/src/billing/notes.md`, before: null, after: "export function x() {}" }]), []);
});
