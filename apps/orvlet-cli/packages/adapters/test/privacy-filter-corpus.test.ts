// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/privacy-filter-corpus.test.ts
// Detector precision and recall of the privacy filter (specs/privacy-filter.md, "Detection").
// The negatives are code-heavy strings that must never be flagged; the positives are generated with
// valid checksums. The figures are printed so the spec can record them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  detectPrivacyFilterSpans,
  type PrivacyFilterCategory,
} from "@orvlet/shared/privacy-filter";

// Deterministic generator so the corpus is the same on every run.
function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = prng(20260926);
const int = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)]!;
const hex = (length: number) => Array.from({ length }, () => "0123456789abcdef"[int(0, 15)]).join("");
const digits = (length: number) => Array.from({ length }, () => String(int(0, 9))).join("");
const base64 = (bytes: number) =>
  Buffer.from(Array.from({ length: bytes }, () => int(0, 255))).toString("base64");
const alnum = (length: number) =>
  Array.from({ length }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[int(0, 61)]).join("");

function uuid(): string {
  const value = hex(32);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-4${value.slice(13, 16)}-${pick(["8", "9", "a", "b"])}${value.slice(17, 20)}-${value.slice(20)}`;
}

const NEGATIVE_GENERATORS: Record<string, () => string> = {
  "git sha-1": () => `commit ${hex(40)}`,
  "short sha": () => `fix: revert ${hex(7)} and ${hex(12)}`,
  "sha-256": () => `sha256:${hex(64)}`,
  uuid: () => `const id = "${uuid()}";`,
  "base64 blob": () => `data: "${base64(int(24, 96))}"`,
  "lockfile integrity": () => `integrity sha512-${base64(64)}`,
  "semver and ranges": () => `"${pick(["react", "zod", "@types/node"])}": "${pick(["^", "~", ">=", ""])}${int(0, 30)}.${int(0, 40)}.${int(0, 99)}"`,
  "four-part version": () => `v${int(1, 9)}.${int(0, 9)}.${int(0, 9)}.${int(0, 9)} and version ${int(1, 9)}.${int(0, 9)}.${int(0, 9)}.${int(0, 9)}`,
  "package specifier": () => `npm i ${pick(["react", "lodash", "@scope/pkg"])}@${int(1, 20)}.${int(0, 9)}.${int(0, 9)}`,
  "epoch ms": () => `createdAt: ${int(1_600_000_000, 1_900_000_000)}${digits(3)}`,
  "epoch us": () => `ts=${int(1_600_000_000, 1_900_000_000)}${digits(6)}`,
  "snowflake id": () => `id: "1${digits(18)}"`,
  "iso date": () => `${int(2000, 2030)}-${String(int(1, 12)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}T${String(int(0, 23)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}Z`,
  "clock time": () => `at ${String(int(0, 23)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}`,
  "css color": () => `color: #${hex(6)}; background: #${hex(3)};`,
  "file path": () => `/Users/dev/project/src/${pick(["a", "b", "c"])}/${hex(6)}.ts:${int(1, 999)}:${int(1, 99)}`,
  "retina asset": () => `<img src="icon@${int(2, 3)}x.png">`,
  "ssh remote": () => `git@github.com:${pick(["org", "team"])}/${hex(5)}.git`,
  "loopback and wildcard": () => pick(["http://127.0.0.1:8080", "0.0.0.0:3000", "255.255.255.255", "http://localhost:5173"]),
  "c++ scope": () => `std::vector<int> v; ${pick(["ns::Type::value", "a::b::c", "Foo::bar()"])}`,
  "python slice": () => `xs[${int(0, 9)}::${int(1, 9)}]`,
  "mac address": () => Array.from({ length: 6 }, () => hex(2)).join(":"),
  "type annotation": () => pick(["password: string;", "token: this.token,", "apiKey?: string | null", "secret: boolean"]),
  "env reference": () => pick(["API_KEY=${API_KEY}", "TOKEN=$GITHUB_TOKEN", "SECRET_KEY=changeme", 'PASSWORD=""']),
  "code reference": () => pick(["const apiKey = process.env.API_KEY;", 'headers: { Authorization: `Bearer ${token}` }', "token = get_token()"]),
  "invalid ssn shape": () => `${pick(["000", "666", "900"])}-${String(int(10, 99))}-${digits(4)}`,
  "invalid phone shape": () => `${int(100, 199)}-${int(100, 999)}-${digits(4)}`,
  "digit run": () => digits(int(8, 12)),
  "kebab identifier": () => `${pick(["pk", "sk", "rk"])}-${pick(["release", "build", "cache"])}-${pick(["candidate", "artifact", "manifest"])}-name`,
  "prose": () => pick([
    "Token authentication is described in the README.",
    "Bearer tokens are sent in the Authorization header.",
    "Set the password in Settings, not in code.",
    "Email the team at the usual address.",
  ]),
  "math and ranges": () => `for (let i = ${int(0, 9)}; i < ${int(100, 9999)}; i++) total += ${int(1, 99)}.${int(1, 99)};`,
  "placeholder literal": () => `expect(out).toBe("[EMAIL_${int(1, 9)}]");`,
  // Lines from this repository that earlier detector versions flagged by mistake.
  "real-code regressions": () =>
    pick([
      'const init = { method: "GET", headers: {}, credentials: "omit", cache: "no-store" };',
      'export const TID_SSH_AUTH_PASSWORD = "ssh-auth-password";',
      'let supported = ["pooling_mode_mean_tokens": "mean", "pooling_mode_cls_token": "first"]',
      'export const SKIP_SECRET = "May contain secrets";',
      '  Credential: "credential",',
      "// Authorization code redirect (RFC 6749 Section 4.1.2.1)",
      '  ["10.0.0.0", 8], ["172.16.0.0", 12], ["224.0.0.0", 4],',
      "### Notice 24ca8559d731b38606649310786324e0b4e060d929e21597dbcb7e88449e22bb",
      '#"{"type":"hello","protocol":1,"token":"\\#(token)"}"#',
      "// postgres://admin:secret@host → postgres://***REDACTED***:***REDACTED***@host",
      "// match scheme://user:pass@host URLs directly",
      'await server.start({ accessToken: "not-a-token" });',
    ]),
};

function luhnCheckDigit(partial: string): string {
  let sum = 0;
  let double = true;
  for (let index = partial.length - 1; index >= 0; index -= 1) {
    let digit = Number(partial[index]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return String((10 - (sum % 10)) % 10);
}

function card(): string {
  const [prefix, length] = pick([["4", 16], ["51", 16], ["2221", 16], ["34", 15], ["6011", 16], ["3530", 16]] as const);
  const partial = prefix + digits(length - prefix.length - 1);
  const number = partial + luhnCheckDigit(partial);
  return pick([" ", "-", ""]) === ""
    ? number
    : number.length === 15
      ? `${number.slice(0, 4)} ${number.slice(4, 10)} ${number.slice(10)}`
      : number.replace(/(\d{4})(?=\d)/g, "$1 ");
}

function iban(): string {
  const country = pick([["DE", 18], ["GB", 18], ["FR", 23], ["NL", 14]] as const);
  const bban =
    country[0] === "GB" || country[0] === "NL"
      ? `${pick(["WEST", "ABNA", "NWBK", "RABO"])}${digits(country[1] - 4)}`
      : digits(country[1]);
  const numeric = `${bban}${country[0]}00`.replace(/[A-Z]/g, (character) => String(character.charCodeAt(0) - 55));
  let remainder = 0;
  for (const digit of numeric) remainder = (remainder * 10 + Number(digit)) % 97;
  const check = String(98 - remainder).padStart(2, "0");
  const compact = `${country[0]}${check}${bban}`;
  return random() < 0.5 ? compact : compact.replace(/(.{4})(?=.)/g, "$1 ");
}

const POSITIVE_GENERATORS: Record<string, { category: PrivacyFilterCategory; make: () => string }> = {
  email: { category: "email", make: () => `mail ${pick(["ana", "j.doe", "ops+alerts"])}${int(1, 99)}@${pick(["example.com", "corp.io", "mail.co.uk"])} now` },
  "phone (NANP)": { category: "phone", make: () => `call ${pick(["(415) 555-", "415-555-", "415.555."])}${digits(4)} today` },
  "phone (international)": { category: "phone", make: () => `+${pick(["44 20", "49 30", "33 1"])} ${digits(4)} ${digits(4)}` },
  card: { category: "card", make: () => `card ${card()} exp` },
  iban: { category: "iban", make: () => `IBAN ${iban()}` },
  ssn: { category: "ssn", make: () => `SSN ${String(int(1, 665)).padStart(3, "0")}-${String(int(1, 99)).padStart(2, "0")}-${String(int(1, 9999)).padStart(4, "0")}` },
  ipv4: { category: "ip", make: () => `host ${int(11, 223)}.${int(0, 255)}.${int(0, 255)}.${int(1, 254)} down` },
  ipv6: { category: "ip", make: () => `addr 2001:db8:${hex(4)}:${hex(4)}::${hex(3)} up` },
  "openai-style key": { category: "secret", make: () => `sk-proj-${alnum(20)}${digits(2)}${alnum(10)}` },
  "github token": { category: "secret", make: () => `ghp_${alnum(36)}` },
  "aws key id": { category: "secret", make: () => `AKIA${alnum(16).toUpperCase()}` },
  jwt: { category: "secret", make: () => `eyJ${alnum(20)}.${alnum(30)}.${alnum(30)}` },
  "env assignment": { category: "secret", make: () => `${pick(["DATABASE_PASSWORD", "STRIPE_SECRET_KEY", "GH_TOKEN"])}=${alnum(24)}` },
  "json secret": { category: "secret", make: () => `{"client_secret": "${alnum(20)}"}` },
  "url password": { category: "secret", make: () => `postgres://app:${alnum(14)}@db.internal:5432/app` },
  "private key": { category: "secret", make: () => `-----BEGIN RSA PRIVATE KEY-----\n${base64(48)}\n-----END RSA PRIVATE KEY-----` },
  "bearer header": { category: "secret", make: () => `Authorization: Bearer ${alnum(10)}${digits(4)}${alnum(10)}` },
};

const SAMPLES_PER_CLASS = 200;

test("no false positives on the code-heavy negative corpus", () => {
  let total = 0;
  let flagged = 0;
  const failures: string[] = [];
  const rows: string[] = [];
  for (const [name, make] of Object.entries(NEGATIVE_GENERATORS)) {
    let classFlagged = 0;
    for (let index = 0; index < SAMPLES_PER_CLASS; index += 1) {
      const sample = make();
      total += 1;
      const detections = detectPrivacyFilterSpans(sample);
      if (detections.length > 0) {
        classFlagged += 1;
        if (failures.length < 20) {
          failures.push(`${name}: ${JSON.stringify(sample)} → ${detections.map((d) => `${d.category}:${d.value}`).join(", ")}`);
        }
      }
    }
    flagged += classFlagged;
    rows.push(`  ${name.padEnd(22)} ${classFlagged}/${SAMPLES_PER_CLASS}`);
  }
  const rate = ((flagged / total) * 100).toFixed(3);
  console.log(`privacy filter negatives: ${flagged}/${total} flagged (false-positive rate ${rate}%)\n${rows.join("\n")}`);
  assert.deepEqual(failures, [], `False positives:\n${failures.join("\n")}`);
});

test("recall on the positive corpus", () => {
  const rows: string[] = [];
  let total = 0;
  let found = 0;
  const misses: string[] = [];
  for (const [name, { category, make }] of Object.entries(POSITIVE_GENERATORS)) {
    let classFound = 0;
    for (let index = 0; index < SAMPLES_PER_CLASS; index += 1) {
      const sample = make();
      total += 1;
      if (detectPrivacyFilterSpans(sample).some((d) => d.category === category)) classFound += 1;
      else if (misses.length < 10) misses.push(`${name}: ${JSON.stringify(sample)}`);
    }
    found += classFound;
    rows.push(`  ${name.padEnd(22)} ${classFound}/${SAMPLES_PER_CLASS}`);
  }
  console.log(`privacy filter positives: ${found}/${total} detected (recall ${((found / total) * 100).toFixed(2)}%)\n${rows.join("\n")}`);
  assert.deepEqual(misses, [], `Missed:\n${misses.join("\n")}`);
});

test("real repository source files are scanned without detector errors", async () => {
  // Informational: counts detections over this repository's own TypeScript sources (which contain
  // fixture keys, attribution addresses and documentation IPs), so a regression in volume shows up.
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const root = join(import.meta.dirname, "..", "src");
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".ts")) files.push(path);
    }
  };
  await walk(root);
  let bytes = 0;
  const byCategory = new Map<string, number>();
  const started = performance.now();
  for (const file of files) {
    const text = await readFile(file, "utf8");
    bytes += text.length;
    for (const detection of detectPrivacyFilterSpans(text)) {
      byCategory.set(detection.category, (byCategory.get(detection.category) ?? 0) + 1);
    }
  }
  const elapsed = performance.now() - started;
  const digest = createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 8);
  console.log(
    `privacy filter over ${files.length} adapter source files (${(bytes / 1024).toFixed(0)} KiB, set ${digest}) in ${elapsed.toFixed(0)} ms: ` +
      JSON.stringify(Object.fromEntries(byCategory)),
  );
  assert.ok(files.length > 50);
});
