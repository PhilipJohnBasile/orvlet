// Run with: pnpm exec tsx --test packages/shared/test/number-trace.row2762.test.ts
// specs/number-trace.md (row 2762): every number of a grounded answer must be found in a source record of
// the turn; otherwise the answer cannot be certified.
import assert from "node:assert/strict";
import test from "node:test";
import { extractNumberClaims, traceNumbers, type NumberTraceSource } from "../src/number-trace.js";

const tool = (id: string, label: string, text: string, truncated = false): NumberTraceSource => ({ id, kind: "tool", label, text, truncated });
const raws = (text: string) => extractNumberClaims(text).map((claim) => claim.raw);

test("claims: numbers with separators, decimals, percents and ranges; not code, links, markers or identifiers", () => {
  assert.deepEqual(raws("Revenue was 1,234,567 (up 12.5%), with 3 regions."), ["1,234,567", "12.5%", "3"]);
  assert.deepEqual(raws("Between 10-20 items cost $45 or -5 off."), ["10", "20", "45", "-5"]);
  assert.deepEqual(raws("1. First step\n2) Second step\n- 7 apples\n## 3. Heading\nText"), ["7"], "list and heading markers are not claims");
  assert.deepEqual(raws("Run `head -20 file` then see ```\nx = 42\n``` and https://example.com/v2/9 or [doc](https://a.b/12)."), [], "code and addresses are not claims");
  assert.deepEqual(raws("Use sha256, utf-8, app2.ts and v1.2.3."), [], "numbers inside identifiers are not claims");
  assert.deepEqual(raws("Shipped on 2026-10-31 at 10:30 for 4 hours."), ["2026-10-31", "10:30", "4"], "a date or time is one claim");
});

test("a number found in a tool result is traced and carries its source record", () => {
  const result = traceNumbers("The report lists 42 files and 1,200 lines.", [
    tool("s1", "Grep TODO", "src/a.ts: 42 matches\nsrc/b.ts: total 1200 lines"),
  ]);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.counts, { traced: 2, untraced: 0 });
  assert.equal(result.numbers[0]!.matches[0]!.sourceId, "s1");
  assert.match(result.numbers[0]!.matches[0]!.snippet, /42 matches/u);
  assert.match(result.numbers[1]!.matches[0]!.snippet, /1200 lines/u, "1,200 equals 1200");
});

test("a number that is in no source makes the answer 'cannot certify' and is named", () => {
  const result = traceNumbers("There are 42 files and 17 of them are slow.", [tool("s1", "Glob", "found 42 files")]);
  assert.equal(result.status, "cannot_certify");
  assert.deepEqual(result.counts, { traced: 1, untraced: 1 });
  const missing = result.numbers.find((entry) => !entry.traced)!;
  assert.equal(missing.claim.raw, "17");
  assert.deepEqual(missing.matches, []);
});

test("the user's own numbers count as sources; invented derivations and roundings do not", () => {
  const sources: NumberTraceSource[] = [
    { id: "u1", kind: "user", label: "Your message", text: "Is 250 a good price?" },
    tool("s1", "Read prices.csv", "item,price\nwidget,1234567"),
  ];
  assert.equal(traceNumbers("250 is the price you gave.", sources).status, "verified");
  assert.equal(traceNumbers("The widget costs about 1.2m.", sources).status, "cannot_certify", "rounded and re-expressed numbers are not traced");
  assert.equal(traceNumbers("Together that is 1234817.", sources).status, "cannot_certify", "a sum nobody recorded is not traced");
  assert.equal(traceNumbers("It is 1234567.", sources).status, "verified");
});

test("a percent sign does not hide a match, but another suffix must match as written", () => {
  const sources = [tool("s1", "Bash", "coverage 85 percent, 1234 hits")];
  assert.equal(traceNumbers("Coverage is 85%.", sources).status, "verified");
  assert.equal(traceNumbers("About 1.2k hits.", sources).status, "cannot_certify");
});

test("dates and times trace as a unit", () => {
  const sources = [tool("s1", "Bash", "built 2026-10-31 10:30:00")];
  assert.equal(traceNumbers("Built on 2026-10-31.", sources).status, "verified");
  assert.equal(traceNumbers("Built on 2026-11-01.", sources).status, "cannot_certify");
});

test("not applicable without numbers or without a tool result; truncation is reported", () => {
  assert.equal(traceNumbers("No figures here.", [tool("s1", "Read", "a 1")]).reason, "no_numbers");
  const noSource = traceNumbers("There are 3 things.", [{ id: "u1", kind: "user", label: "Your message", text: "3" }]);
  assert.equal(noSource.status, "not_applicable");
  assert.equal(noSource.reason, "no_sources");
  const cut = traceNumbers("There are 9 things.", [tool("s1", "Bash", "1 2 3", true)]);
  assert.equal(cut.status, "cannot_certify");
  assert.equal(cut.sourcesTruncated, true);
});

test("fabricated dose in a specialist answer is caught (row 2729 example)", () => {
  const facts = tool("s1", "limit_check", "widget limit 0.4% in tier 4; gadget limit 0.1%");
  assert.equal(traceNumbers("Widget is limited to 0.4% and gadget to 0.1%.", [facts]).status, "verified");
  const invented = traceNumbers("Widget is limited to 0.4% and gadget to 2%.", [facts]);
  assert.equal(invented.status, "cannot_certify");
  assert.equal(invented.numbers.find((entry) => !entry.traced)!.claim.raw, "2%");
});

test("at most 200 claims are kept", () => {
  const text = Array.from({ length: 260 }, (_, index) => `${index + 1000}`).join(" ");
  assert.equal(extractNumberClaims(text).length, 200);
});
