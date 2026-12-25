import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { licenseDetailFor, parseThirdPartyNotices, searchLicenseEntries } from "../src/open-source-licenses.js";

const root = join(fileURLToPath(new URL("../../..", import.meta.url)));

test("parses the real generated notices: packages with version, licence id, component and full text (row 3130)", async () => {
  const parsed = parseThirdPartyNotices(await readFile(join(root, "THIRD-PARTY-NOTICES.md"), "utf8"));
  const npm = parsed.list.entries.filter((entry) => entry.component === "npm package");
  assert.ok(npm.length >= 300, `npm packages: ${npm.length}`);
  const anthropic = parsed.list.entries.find((entry) => entry.id === "npm:@ai-sdk/anthropic@3.0.81");
  assert.deepEqual({ name: anthropic?.name, version: anthropic?.version, license: anthropic?.license }, { name: "@ai-sdk/anthropic", version: "3.0.81", license: "Apache-2.0" });
  const detail = licenseDetailFor(parsed, anthropic!);
  assert.ok(detail.notices.length >= 1);
  assert.match(detail.notices[0]!.text, /Apache License|Licensed under the Apache License/u);
  assert.ok(parsed.list.entries.some((entry) => entry.component === "Copied source" && entry.name.startsWith("shadcn")));
  const withText = npm.filter((entry) => licenseDetailFor(parsed, entry).notices.length > 0).length;
  assert.ok(withText / npm.length > 0.9, `most packages have a notice text: ${withText}/${npm.length}`);
});

test("search matches name, version, licence id and component", async () => {
  const parsed = parseThirdPartyNotices(await readFile(join(root, "THIRD-PARTY-NOTICES.md"), "utf8"));
  const entries = parsed.list.entries;
  assert.ok(searchLicenseEntries(entries, "codemirror lang-css").every((entry) => entry.name.includes("lang-css")));
  assert.ok(searchLicenseEntries(entries, "apache-2.0 @ai-sdk").length >= 5);
  assert.deepEqual(searchLicenseEntries(entries, "").length, entries.length);
  assert.equal(searchLicenseEntries(entries, "zzzz-no-such-package").length, 0);
});
