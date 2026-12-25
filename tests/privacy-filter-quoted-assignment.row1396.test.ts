// Run with: pnpm exec tsx --test tests/privacy-filter-quoted-assignment.row1396.test.ts
// The model-facing privacy filter's quoted-assignment rule (specs/privacy-filter.md): the linear-time
// anchoring added for row 1396 must still find every name the earlier rule found inside a run of
// name characters, and must stay fast on long runs.
import assert from "node:assert/strict";
import test from "node:test";
import { detectPrivacyFilterSpans } from "../packages/shared/src/privacy-filter/detectors.ts";

const S = "Zq7xV9mK2pL4wN8t";
const secrets = (text: string) => detectPrivacyFilterSpans(text, { categories: ["secret"] }).map((span) => text.slice(span.start, span.end));

test("quoted values after flag, digit-led, dotted and dashed names are detected", () => {
  for (const text of [
    `--password="${S}"`,
    `mysql --password='${S}'`,
    `app --api-key="${S}"`,
    `--client-secret="${S}"`,
    `-password="${S}"`,
    `1password="${S}"`,
    `.secret = '${S}'`,
    `--db-password="${S}"`,
    `x-api-key: "${S}"`,
    `my.password: "${S}"`,
    `config.api_key = "${S}"`,
    `{"password":"${S}"}`,
    `user-password: "${S}"`,
    `env:PASSWORD="${S}"`,
    `key1secret="${S}"`,
    `settings.0.password: "${S}"`,
  ]) {
    assert.deepEqual(secrets(text), [S], text);
  }
});

test("URL passwords are found after a dotted, dashed or digit prefix", () => {
  for (const text of [`postgres://admin:${S}@db/app`, `x.https://u:${S}@host/`, `1.ftp://u:${S}@host/`, `--url=redis://u:${S}@h:6379`]) {
    assert.deepEqual(secrets(text), [S], text);
  }
});

test("long runs of name characters are scanned in linear time", () => {
  for (const text of ["curl " + "a".repeat(200_000), "a1".repeat(100_000), "a.".repeat(100_000), "-a".repeat(100_000)]) {
    const started = performance.now();
    secrets(text);
    assert.ok(performance.now() - started < 2_000, text.slice(0, 12));
  }
});
