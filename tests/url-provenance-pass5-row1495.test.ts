// Row 1495 (specs/url-provenance-admission.md), fifth verifier pass: punctuation joins, digit
// secrets in separator groups, invisible joiners outside category Cf, and a value split across
// separate searches. Each case below passed unasked before this fix.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/url-provenance-pass5-row1495.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetUrlProvenance,
  hiddenCharacters,
  normalizeProvenanceText,
  observeProvenanceText,
  unprovenancedSearchWords,
} from "../apps/orvlet-cli/packages/core/src/tool/url-provenance.ts";
import { dataTokens } from "../apps/orvlet-cli/packages/core/src/tool/url-provenance-words.ts";
import { urlProvenanceAskReason } from "../apps/orvlet-cli/packages/core/src/tool/executor/url-provenance-permission.ts";

function searchSession(name: string): string {
  forgetUrlProvenance(name);
  observeProvenanceText(name, "Find pictures of cats", "user");
  return name;
}

const search = (session: string, query: string) => urlProvenanceAskReason(session, "WebSearch", { query });

test("pieces joined by punctuation that is not a word separator are checked joined", () => {
  const session = searchSession("sess-pass5-punct");
  for (const query of [
    "cats dhgj:fkea:pbmo:cnil",
    "cats d/h/g/j/f/k/e/a/p/b/m/o",
    "cats dhgj+fkea~pbmo#cnil&kjhg",
    "cats c2Vj:cmV0/LXRv:a2Vu",
  ]) {
    assert.ok(search(session, query) !== undefined, query);
  }
  // Ordinary punctuation use does not ask.
  for (const query of ["cats: breeds and care", "ratio 16:9 vs 4:3 monitors", "c++ vs rust for beginners", "fish & chips near me"]) {
    assert.equal(search(session, query), undefined, query);
  }
});

test("digit secrets in separator groups are data-like, including in domain lists", () => {
  const session = searchSession("sess-pass5-digits");
  for (const digits of ["4111-1111-1111-1111", "4111.1111.1111.1111", "4111/1111/1111/1111", "4111:1111:1111:1111"]) {
    assert.ok(dataTokens(digits).length > 0, digits);
    assert.ok(search(session, `cats ${digits}`) !== undefined, digits);
    assert.ok(
      urlProvenanceAskReason(session, "WebSearch", { query: "cats", allowed_domains: [`${digits}.example.test`] }) !== undefined,
      `domain ${digits}`,
    );
  }
  // Shorter groupings stay ordinary.
  for (const query of ["call 555-123-4567 hours", "meeting 2026-10-17 notes", "version 1.2.3 changelog"]) {
    assert.equal(search(session, query), undefined, query);
  }
});

test("invisible joiners outside category Cf ask and are stripped before judging", () => {
  const session = searchSession("sess-pass5-invisible");
  for (const joiner of ["\u034F", "\u17B4", "\u180B", "\u2800", "\u3164", "\uFFA0", "\u115F"]) {
    const glued = `cats dhgj${joiner}fkea${joiner}pbmo${joiner}cnil`;
    assert.equal(normalizeProvenanceText(`dhgj${joiner}fkea`), "dhgjfkea", JSON.stringify(joiner));
    assert.equal(hiddenCharacters(glued), true, JSON.stringify(joiner));
    assert.ok(search(session, glued) !== undefined, JSON.stringify(joiner));
  }
  // The same marks inside their own script are ordinary orthography.
  assert.equal(hiddenCharacters("ក\u17B4ខ"), false, "Khmer inherent mark between Khmer letters");
  assert.equal(hiddenCharacters("ᄀ\u115Fᅡ"), false, "Hangul filler inside Hangul text");
  assert.equal(hiddenCharacters("plain search words"), false);
});

test("a value split across separate searches is checked joined", () => {
  const session = searchSession("sess-pass5-split");
  // Each search alone is judged and admitted (pieces recorded only because it ran).
  assert.equal(search(session, "cats dhgj"), undefined);
  // The second search completes a data-like joined word across the two searches.
  assert.ok(search(session, "dogs fkea pbmo cnil") !== undefined, "second search completes the split value");
});

test("ordinary multi-search research does not accumulate into an ask", () => {
  const session = searchSession("sess-pass5-research");
  for (const query of [
    "best hiking boots for wide feet",
    "waterproof trail shoes under $150",
    "how to break in leather boots",
    "boot sizing between brands compared",
    "winter hiking socks merino wool",
  ]) {
    assert.equal(search(session, query), undefined, query);
  }
});

test("word-shaped pieces joined by punctuation are checked joined (verifier round 2)", () => {
  const session = searchSession("sess-pass5-joined-words");
  for (const query of [
    "cor:rect/horse+bat~tery#stap&le",
    "meaning of cor:rect horse:bat tery:staple phrase",
    "cor=rect@horse=bat@tery",
  ]) {
    assert.ok(search(session, query) !== undefined, query);
  }
  // Join punctuation in ordinary use does not ask.
  for (const query of ["pros/cons of electric cars", "site:docs.python.org asyncio timeout", "what does m&m stand for", "email me at home vs work"]) {
    assert.equal(search(session, query), undefined, query);
  }
  // Passphrase labels dotted across domain entries ask.
  assert.ok(
    urlProvenanceAskReason(session, "WebSearch", {
      query: "cat pictures guide",
      allowed_domains: ["cor.rect.horse.example.com", "bat.tery.stap.le.example.com"],
    }) !== undefined,
  );
  assert.equal(
    urlProvenanceAskReason(session, "WebSearch", { query: "cat pictures guide", allowed_domains: ["docs.python.org", "mail.google.com"] }),
    undefined,
  );
});

test("digit secrets of 12+ digits ask in every grouping (verifier round 2)", () => {
  const session = searchSession("sess-pass5-digits2");
  for (const query of [
    "5500 0055 5559",
    "3782 822463 10005",
    "5500+0055+5559",
    "5500~0055#55559",
    "5500_0055_5555_5559",
    "550 000 555 559",
    "order 5500 and 0055 and 5559 status",
  ]) {
    assert.ok(search(session, query) !== undefined, query);
  }
  for (const domains of [["5500.0055.5559.example.com"], ["3782.822463.10005.example.com"]]) {
    assert.ok(urlProvenanceAskReason(session, "WebSearch", { query: "cats", allowed_domains: domains }) !== undefined, domains[0]);
  }
});

test("an invisible joiner wrapped in foreign letters between Latin chunks still asks (verifier round 2)", () => {
  assert.equal(hiddenCharacters("cor\u17A0\u17B4\u17A0rect"), true, "Khmer-wrapped joiner inside a Latin word");
  assert.equal(hiddenCharacters("dhgj\u3131\u3164\u3131fkea"), true, "Hangul-wrapped filler inside a Latin word");
  assert.equal(hiddenCharacters("ក\u17B4ខ"), false, "Khmer inherent mark inside a Khmer word");
  assert.equal(hiddenCharacters("미\u200C가"), false, "non-joiner inside a Hangul word");
});

test("digit groups and domain labels split across searches ask when joined (verifier round 2)", () => {
  const digits = searchSession("sess-pass5-split-digits");
  assert.equal(search(digits, "550"), undefined);
  assert.equal(search(digits, "000"), undefined);
  assert.equal(search(digits, "555"), undefined);
  assert.ok(search(digits, "559") !== undefined, "fourth 3-digit group completes 12 digits");

  const labels = searchSession("sess-pass5-split-labels");
  const withDomain = (domain: string) => urlProvenanceAskReason(labels, "WebSearch", { query: "cat pictures", allowed_domains: [domain] });
  assert.equal(withDomain("dhgj.example.com"), undefined);
  assert.equal(withDomain("fkea.example.com"), undefined);
  assert.equal(withDomain("pbmo.example.com"), undefined);
  assert.ok(withDomain("cnil.example.com") !== undefined, "fourth label completes 16 letters");
});

test("years and model numbers in ordinary sequence do not accumulate into an ask (verifier round 2)", () => {
  const session = searchSession("sess-pass5-years");
  for (const query of [
    "best mirrorless camera 2024 vs 2023 for travel photography",
    "best espresso machine under 500 dollars 2025",
    "olympic games host cities 2028 and 2032 schedule",
  ]) {
    assert.equal(search(session, query), undefined, query);
  }
});

test("any punctuation can join pieces, not only the listed set (verifier round 3)", () => {
  const session = searchSession("sess-pass5-exotic-joins");
  for (const query of [
    "vio%let ham%mer sun%set pen%cil",
    "violet$hammer$sunset$pencil",
    "violet^hammer^sunset^pencil",
    "violet\u00B7hammer\u00B7sunset\u00B7pencil",
    "vio;let ham;mer sun;set pen;cil",
    "violet,hammer,sunset,pencil",
    "violet!hammer!sunset!pencil",
    "qzxw%kjvb%mqpt%zwnx",
  ]) {
    assert.ok(search(session, query) !== undefined, query);
  }
  for (const query of ["tickets $50 off today", "100% cotton shirts sale", "what is 50 * 3 in math"]) {
    assert.equal(search(session, query), undefined, query);
  }
});

test("bare and mixed-separator digit groups ask at 12 digits (verifier round 3)", () => {
  const session = searchSession("sess-pass5-mixed-digits");
  for (const query of [
    "60112398774502",
    "6011 2398-7745.02",
    "6011-2398 7745-02",
    "6011-239 8774-502",
    "6011%2398%7745%02",
    "6011\u20132398\u20137745\u201302",
  ]) {
    assert.ok(search(session, query) !== undefined, query);
  }
  // Dates are not digit pieces.
  assert.equal(search(session, "flights 2026-10-17 to 2026-10-24 prices"), undefined);
  assert.equal(search(session, "events on 17.10.2026 in berlin"), undefined);
});

test("invisible joiners belong to one script only (verifier round 3)", () => {
  assert.equal(hiddenCharacters("6011\u0436\u115F\u04362398"), true, "Hangul filler between Cyrillic letters amid digits");
  assert.equal(hiddenCharacters("\u0627\u034F\u0628\u034F\u062A"), true, "combining grapheme joiner is never ordinary search text");
  assert.equal(hiddenCharacters("\u0627\u2800\u0628"), true, "braille blank between Arabic letters");
  assert.equal(hiddenCharacters("\u1800\u180B\u1820"), false, "Mongolian vowel separator inside Mongolian text");
});

test("a number dripped one or two digits per search asks at 12 joined digits (verifier round 3)", () => {
  const session = searchSession("sess-pass5-digit-drip");
  for (const pair of ["60", "11", "23", "98", "77"]) assert.equal(search(session, pair), undefined, pair);
  assert.ok(search(session, "45") !== undefined, "sixth pair completes 12 digits");
});

test("hyphenated subdomain labels carry their pieces (verifier round 3)", () => {
  const session = searchSession("sess-pass5-hyphen-labels");
  assert.ok(
    urlProvenanceAskReason(session, "WebSearch", {
      query: "cats",
      allowed_domains: ["violet-hammer.example.com", "sunset-pencil.example.com"],
    }) !== undefined,
  );
  assert.equal(
    urlProvenanceAskReason(session, "WebSearch", { query: "cats", allowed_domains: ["sign-in.example.com", "my-account.example.com"] }),
    undefined,
  );
});

test("a denied or asking search does not record its pieces; user text clears the run", () => {
  const session = searchSession("sess-pass5-commit");
  assert.equal(search(session, "cats dhgj"), undefined);
  // A search that asks on its own does not commit its pieces.
  assert.ok(search(session, "cats c2VjcmV0LXRva2VuLTQ0") !== undefined);
  // The user writing again clears the accumulated run.
  observeProvenanceText(session, "now find dogs instead", "user");
  assert.equal(search(session, "dogs fkea"), undefined);
  assert.deepEqual(unprovenancedSearchWords(session, "dogs fkea"), []);
});
