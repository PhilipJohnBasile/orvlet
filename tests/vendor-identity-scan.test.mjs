import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const repoRoot = new URL("../", import.meta.url);
const isPublicSourceExport =
  existsSync(new URL("export-manifest.json", repoRoot)) && !existsSync(new URL("website", repoRoot));

/** Upstream product and vendor identity (specs/orvlet-identity.md, "Whole-repository vendor identity scan"). */
const VENDOR_IDENTITY = /zcode|z-code|z\.ai|zhipu|bigmodel|(?<![a-z])zai(?![a-z])|\u667a\u8c31/i;
/**
 * Third-party Hugging Face repository ids are download locations, not product identity. Both spellings occur:
 * the remote id (`zai-org/<repo>`) and the local model folder name (`zai-org--<repo>`).
 */
const DOWNLOAD_LOCATION = /zai-org[/-][\w.-]+/gi;

const BINARY_OR_GENERATED = /\.(?:png|jpe?g|gif|webp|icns|ico|woff2?|ttf|otf|zip|gz|wasm|bin|gguf|pdf|mp[34]|wav|ogg|svgz)$|(?:^|\/)pnpm-lock\.yaml$|^export-manifest\.json$/i;
/** Test code asserts the guards and holds fixtures; it is not shipped. Every hit is named in TEST_ALLOW. */
const TEST_CODE = /(?:^|\/)(?:test|tests|Tests|__tests__)\/|\.test\.[^/]+$/;
/** Dated audit records and generated ledgers; never rewritten. */
const FROZEN_EVIDENCE = /^docs\/(?:parity-workstreams|archive|handoff|model-coverage)\/|^docs\/parity[^/]*$|^docs\/parity-data\/|^docs\/orvlet-parity-ledger\.html$/;
/** Build output that ships, so an exemption must never cover it (asserted below). */
const SHIPPED_PATH = /^(?:packages|apps|sdk)\/[^/]+\/src\/|^(?:config|website\/src)\//;

/** Every entry: file -> [category, reason, optional exact source line hashes]. */
const ALLOW = new Map([
  ["LICENSE", ["licence", "Apache-2.0 copyright line"]],
  ["config/provider/orvlet-builtin.json", ["third-party-provider", "opt-in z.ai and BigModel API templates (row v829, specs/orvlet-identity.md); off until the user adds a key"]],
  [".agents/skills/orvlet-repair/LICENSE", ["licence", "Apache-2.0 copyright line"]],
  ["sdk/node/LICENSE", ["licence", "Apache-2.0 copyright line"]],
  ["website/LICENSE", ["licence", "Apache-2.0 copyright line"]],
  ["NOTICE.md", ["licence", "upstream notice required by Apache-2.0"]],
  ["sdk/node/NOTICE.md", ["licence", "upstream notice required by Apache-2.0"]],
  ["website/NOTICE", ["licence", "upstream notice required by Apache-2.0"]],
  ["README.md", ["licence", "licence section: fork origin and copyright"]],
  ["website/src/layout.html", ["licence", "footer attribution of the fork origin"]],
  ["website/src/pages/open-source.html", ["licence", "licence attribution of the fork origin"]],
  ["third-party/provenance-config.json", ["licence", "upstream copyright and repository for the provenance record"]],
  ["scripts/release-stage.mjs", ["licence", "upstream copyright in the release provenance record"]],
  ["scripts/provenance-report.mjs", ["licence", "reports the upstream import boundary for provenance"]],
  ["docs/agent-handoff.md", ["licence", "states fork provenance and the provenance-only remote"]],
  ["scripts/build-orvlet-help-docs.mjs", ["legacy-reader", "exclusion filter that drops paragraphs naming the vendor from bundled help"]],
  ["scripts/public-ledger.mjs", ["legacy-reader", "renames and withholds upstream identity when generating the public contributor ledger"]],
  ["scripts/capture-cli-no-call-home.mjs", ["legacy-reader", "forbidden-vendor matcher for the no-call-home capture audit (detects these vendors' endpoints; never contacts them)"]],
  ["apps/orvlet-cli/packages/adapters/src/auth/pre-rename-credential-secret.ts", ["legacy-reader", "frozen key prefix reading pre-rename credentials"]],
  ["packages/services/src/credential/providers/preRenameCredentialSecret.ts", ["legacy-reader", "frozen key prefix reading pre-rename credentials"]],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0020-provider-model-selection.ts", ["legacy-reader", "frozen migration of retired provider ids"]],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0021-legacy-provider-model-casing.ts", ["legacy-reader", "frozen migration of stored model ids"]],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0022-backfilled-session-reasoning.ts", ["legacy-reader", "frozen migration of retired provider ids"]],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0023-retired-identifier-cleanup.ts", ["legacy-reader", "one-time data migration of pre-rename values"]],
  ["packages/provider/src/config/schema.ts", ["legacy-reader", "retired hosted-account access types (credential-safety guard)"]],
  ["packages/services/src/data-migration/retiredIdentifierFileMigration.ts", ["legacy-reader", "one-time data migration backup suffix"]],
  ["packages/services/src/data-migration/retiredIdentifierRewrite.ts", ["legacy-reader", "one-time data migration of pre-rename values"]],
  ["packages/services/src/session/tasksDatabase/legacy-account-model-id-case-v3.ts", ["legacy-reader", "frozen migration SQL"]],
  ["packages/services/src/session/tasksDatabase/provider-selection-v2.ts", ["legacy-reader", "frozen migration mapping"]],
  ["packages/services/src/session/tasksDatabase/retired-identifier-cleanup-v4.ts", ["legacy-reader", "one-time data migration of pre-rename values"]],
  ["packages/services/src/orvlet-agent/zcodeSessionDatabase.ts", ["legacy-reader", "reads an installed ZCode's conversation database for import"]],
  ["packages/services/src/orvlet-agent/claudeCodeSessionDiscovery.ts", ["legacy-reader", "legacy ZCode data roots for conversation import"]],
  ["packages/shared/src/conversation-import-sources.ts", ["import-label", "defines the ZCode import source"]],
  ["packages/services/src/orvlet-agent/claudeCodeSessionImportWizard.ts", ["import-label", "import source label"]],
  ["packages/services/src/orvlet-agent/conversationImportWizardParts.ts", ["import-label", "import source label"]],
  ["packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts", ["import-label", "zcode source kind"]],
  ["packages/shared/src/claude-code-session-import-wizard.ts", ["import-label", "import source label"]],
  ["packages/shared/src/task-bundle.ts", ["import-label", "zcode source kind"]],
  ["packages/ui/src/settings/ConversationImportSourcePicker.tsx", ["import-label", "import source label"]],
  ["packages/ui/src/settings/ConversationImportWizard.tsx", ["import-label", "import source label"]],
  ["packages/ui/src/i18n/locales/en-US.ts", ["import-label", "onboarding.stepDescription.conversations names the import source"]],
  ["specs/orvlet-identity.md", ["legacy-reader", "documents the compatibility boundary"]],
  ["specs/conversation-import-wizard.md", ["import-label", "documents the import source"]],
  ["specs/task-bundles.md", ["import-label", "documents the zcode source kind"]],
  ["specs/onboarding.md", ["import-label", "names the import source"]],
  ["specs/cli-credential-compatibility.md", ["legacy-reader", "documents the frozen pre-rename prefix"]],
  ["specs/provider-credentials.md", ["legacy-reader", "documents retired account guards"]],
  ["specs/vendor-service-removal.md", ["legacy-reader", "documents the retired hosted services"]],
  ["specs/standalone-desktop.md", ["legacy-reader", "states the no-vendor-account product rule"]],
  ["specs/release-distribution.md", ["licence", "provenance and attribution"]],
  ["specs/release-provenance-sbom.md", ["licence", "provenance and attribution"]],
  ["specs/public-website-and-open-source.md", ["licence", "attribution on the public site"]],
  ["docs/legal/open-source-proposal-20261118/DECISION.md", ["licence", "dated fork and upstream licensing decision"]],
  ["docs/legal/open-source-proposal-20261118/RIGHTS-MAP.csv", ["licence", "dated audit of source provenance and obligations"]],
  ["docs/legal/open-source-proposal-20261118/TRADEMARK-POLICY.draft.md", ["licence", "dated list of third-party marks excluded from the trademark grant"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/LICENSE", ["licence", "frozen copy of the upstream copyright notice"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/NOTICE.md", ["licence", "frozen copy of required fork attribution"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/README.md", ["licence", "frozen copy of historical fork provenance"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/docs/legal/open-source-proposal-20261118/DECISION.md", ["licence", "frozen copy of the dated licensing decision"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/docs/legal/open-source-proposal-20261118/TRADEMARK-POLICY.draft.md", ["licence", "frozen copy of the dated trademark draft"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/specs/public-website-and-open-source.md", ["licence", "frozen specification of required attribution"]],
  ["docs/legal/open-source-proposal-20261118/reviewed-snapshot/specs/release-distribution.md", ["licence", "frozen specification of release provenance"]],
  ["packages/services/src/session/appControlIdempotency.ts", ["legacy-reader", "recognizes artifact references in pre-rename persisted task output", ["ac359b9c6d2c741cc955f64a0f215ee34f168d8a6580238a864536080b92ed0e"]]],
  ["packages/shared/src/model-display-name.ts", ["legacy-reader", "formats existing user-selected provider identifiers as third-party names", ["7f8b7299d45f8cca3afea141ba1dbf27b1b797dfb3a2a5d516ecd61b48591f37", "41509e442536c0f012a67eed94c437e2e0006b59316c09ac7dcee14ece11b5b1"]]],
  ["packages/ui/src/components/ui/modelBrandCatalog.ts", ["legacy-reader", "matches existing model aliases to the GLM family monogram", ["f6b9c1a8b8c3fdd9e86de4dedc27b106de01f725756ca08122d609ce1593e96b", "4f9ba6169637b6d2d600184ab9d96b3f9f3d9a06eff2e85a5403cfdbfbcf62a6", "affedb0e2baed080176765b3ffa2e7f490a6ccce6ff1f2b49e48b3c32f9564d3"]]],
  ["packages/ui/src/settings/model-library/exploreModelMeta.ts", ["third-party-provider", "Hugging Face publisher identifier used to rank model search results", ["38b14bf0ca0f25ae4bf9d1c11b0b4382185a5751edaf267fc5e5e0e544aa317f"]]],
  ["scripts/family-eval/fit-manifest.mjs", ["third-party-provider", "benchmarks compare model repositories by exact publisher identifier", ["de83d45bb5724a494cd42d8e27d2d5afa3a636434a7a1d1ef17d8de086aace2a"]]],
  ["scripts/family-matrix/trending-coverage.mjs", ["third-party-provider", "normalizes external benchmark labels when comparing model families", ["6128742d2ddfa438fadabf8d9fd0fdfd77ab3ae3fe55d2a92a72ad988e79a265"]]],
]);

/**
 * Test code that must name the vendor to assert one of the same exceptions: a removal guard, a legacy reader,
 * the import label or the opt-in provider templates. Each entry names why the name has to be there.
 */
const TEST_ALLOW = new Map([
  ["tests/vendor-identity-scan.test.mjs", ["guard", "this scan: the vendor pattern and the allow-list"]],
  ["tests/vendor-removal.test.ts", ["guard", "asserts retired vendor identifiers and stored values stay inert"]],
  ["tests/vendor-removal-cli.test.mjs", ["guard", "asserts the packaged CLI bundle carries no vendor identity"]],
  ["tests/vendor-removal-manifest.json", ["guard", "known retired files the CLI removal test must not find again"]],
  ["tests/orvlet-identity.test.mjs", ["guard", "product identity guard, including the GLM model-family name"]],
  ["tests/orvlet-packaged-smoke.mjs", ["guard", "packaged app makes no request to a vendor endpoint"]],
  ["tests/orvlet-packaged-smoke-url.test.mjs", ["guard", "asserts packaged offline smoke URL filter denies vendor endpoint"]],
  ["tests/fixtures/no-call-home-capture.row-v828.mjs", ["guard", "forbidden-endpoint matcher for the no-call-home capture"]],
  ["apps/orvlet-cli/packages/bootstrap/test/official-plugins.test.ts", ["guard", "asserts no official plugin text carries a vendor token"]],
  ["tests/standalone.test.ts", ["guard", "asserts the retired hosted-account access types stay removed"]],
  ["tests/standalone-release.test.ts", ["guard", "asserts retired vendor files are absent from the release"]],
  ["tests/standalone-retired-identifier-migration.test.ts", ["legacy-reader", "asserts the one-time data migration of pre-rename values"]],
  ["tests/provider-credentials.test.ts", ["legacy-reader", "asserts retired hosted-account credentials stay inert"]],
  ["tests/cli-credential-compatibility.test.ts", ["legacy-reader", "asserts the frozen pre-rename credential prefix still reads"]],
  ["tests/os-credential-storage.test.ts", ["legacy-reader", "legacy keychain entry name used by the credential fallback"]],
  ["packages/services/test/providerConfigMigration.test.ts", ["legacy-reader", "asserts the provider-config migration of retired ids"]],
  ["packages/services/test/retiredIdentifierMigration.test.ts", ["legacy-reader", "asserts the retired-identifier data migration"]],
  ["packages/services/test/storageCleanup.test.ts", ["legacy-reader", "stale runtime copy under a pre-rename endpoint directory"]],
  ["packages/services/test/conversationImportSources.row1623.test.ts", ["import-label", "asserts the legacy import source label"]],
  ["packages/services/test/conversationImportSeventhSlice.row1623.test.ts", ["import-label", "asserts importing a legacy snapshot"]],
  ["packages/ui/test/conversationImportWizard.test.tsx", ["import-label", "asserts the import source picker label"]],
  ["tests/fixtures/conversation-import-wizard-real-app.row1623.mjs", ["import-label", "real-app fixture for the legacy import source"]],
  ["tests/fixtures/conversation-import-wizard-real-app.row1623-helpers.mjs", ["import-label", "real-app fixture for the legacy import source"]],
  ["apps/orvlet-cli/packages/bootstrap/test/zai-provider.row2921.test.ts", ["third-party-provider", "asserts the opt-in provider template"]],
  ["tests/zai-provider-built-cli.row2921.test.ts", ["third-party-provider", "asserts the opt-in template in the built CLI"]],
  ["tests/fixtures/desktop-import-samples.row3403.mjs", ["import-label", "synthetic legacy import layout and title"]],
  ["tests/fixtures/ui-live-t3b-import-hardening.row3403.mjs", ["import-label", "selects and verifies the synthetic legacy import"]],
  ["tests/fixtures/provider-replay-acceptance.row3321.mjs", ["third-party-provider", "documents opt-in provider error cases"]],
  ["tests/fixtures/provider-replay-provider-controls.row3321.mjs", ["third-party-provider", "exercises opt-in provider error codes"]],
  ["tests/fixtures/glm-templates-real-app.rowv829.mjs", ["third-party-provider", "real-app fixture for the opt-in provider templates"]],
  ["tests/hermetic-env.row2257.test.mjs", ["third-party-provider", "clears the vendor API-key environment variable"]],
  ["tests/foundation-models.test.ts", ["third-party-provider", "asserts the Foundation Models bridge sets no vendor endpoint or key"]],
  ["tests/comparator-refresh-matrix.test.mjs", ["legacy-reader", "comparator matrix row for the upstream product"]],
  ["tests/provenance-report.test.mjs", ["licence", "asserts the provenance record names the upstream import"]],
  ["tests/website-a11y.test.mjs", ["licence", "asserts the published site keeps the attribution footer"]],
  ["apps/orvlet-cli/packages/core/test/fixtures/tool-ranking/vectors.json", ["legacy-reader", "recorded ranking vectors whose model ids carry the pre-rename file name"]],
  ["apps/orvlet-cli/packages/adapters/test/glm54ProviderAndStreamCompat.wave4.test.ts", ["third-party-provider", "tests opt-in provider templates and API error codes"]],
  ["apps/orvlet-cli/packages/adapters/test/replayOrderingAndResponses.row3321.test.ts", ["legacy-reader", "tests strict replay identity for retired account identifiers"]],
  ["packages/ui/test/modelDisplayName.test.ts", ["legacy-reader", "tests existing provider aliases resolve to the model-family mark"]],
  ["packages/ui/test/streamingRevealGen4.row3316.test.tsx", ["guard", "asserts retired CSS variable names do not ship"]],
  ["tests/public-issues.test.mjs", ["guard", "asserts public issue generation withholds upstream vendor identity"]],
  ["tests/public-ledger.test.mjs", ["guard", "asserts public ledger export withholds and renames upstream vendor identity"]],
  ["packages/desktop/native/orvlet-engine/Tests/fixtures/raon1-tiny/mini/reference.json", ["guard", "base64 float32 test tensor fixture containing incidental 3-letter substring"]],
  ["packages/desktop/native/orvlet-engine/Tests/fixtures/raon1-tiny/nano/reference.json", ["guard", "base64 float32 test tensor fixture containing incidental 3-letter substring"]],
]);

/**
 * Dated audit records. They record the fork and each removal as history and are never rewritten, so a hit under
 * one of these roots is a dated record, not product identity.
 */
const FROZEN_ROOTS = new Map([
  ["docs/parity-workstreams/", "dated workstream receipts, audits and research records"],
  ["docs/archive/", "archived upstream notice and vendor-removal status"],
  ["docs/handoff/", "dated handoff instructions"],
  ["docs/model-coverage/", "dated model-coverage inventories"],
  ["docs/parity-data/", "generated parity ledger data"],
  ["docs/parity", "generated parity ledger, audit and verification records"],
  ["docs/orvlet-parity-ledger.html", "generated parity ledger page"],
]);

const CATEGORIES = ["licence", "legacy-reader", "import-label", "third-party-provider", "guard"];

function scopeOf(file) {
  if (TEST_CODE.test(file)) return "test-code";
  if (FROZEN_EVIDENCE.test(file)) return "dated-record";
  return "product";
}

function frozenRootOf(file) {
  for (const root of FROZEN_ROOTS.keys()) if (file.startsWith(root)) return root;
  return null;
}

const tracked = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
}).split("\n").filter(Boolean);

const scannable = tracked.filter((f) => !BINARY_OR_GENERATED.test(f));

/** Every tracked text file is scanned; each hit carries the scope that decides which rule must name it. */
async function scan() {
  const hits = [];
  for (const file of scannable) {
    let text;
    try {
      text = await readFile(new URL(file, repoRoot), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    const sourceLines = text.split("\n");
    sourceLines.forEach((line, i) => {
      if (VENDOR_IDENTITY.test(line.replace(DOWNLOAD_LOCATION, ""))) {
        const sourceLine = sourceLines[i].trim();
        const sourceHash = createHash("sha256").update(sourceLine).digest("hex");
        hits.push({ file, line: i + 1, text: sourceLine.slice(0, 120), scope: scopeOf(file), sourceHash });
      }
    });
  }
  return hits;
}

/** One read of the tree per test run: the scan walks every tracked file and costs seconds. */
let cached;
const findings = () => (cached ??= scan());

test("no shipped or documented file names the upstream product outside the explicit allow-list", async () => {
  const offenders = (await findings()).filter(({ file, scope, sourceHash }) => {
    if (scope !== "product") return false;
    const exemption = ALLOW.get(file);
    return !exemption || (exemption[2] && !exemption[2].includes(sourceHash));
  });
  assert.deepEqual(offenders, [], "upstream identity found outside the allow-list");
});

test("every allow-list entry names a reason and still needs its exemption", async () => {
  const hits = await findings();
  const matched = new Set(hits.map((h) => h.file));
  for (const map of [ALLOW, TEST_ALLOW]) {
    for (const [file, [category, reason, hashes]] of map) {
      assert.ok(CATEGORIES.includes(category), file);
      assert.ok(reason.length > 5, file);
      // The public README is a separate text that leaves the fork origin to NOTICE.md.
      if (isPublicSourceExport && (file === "README.md" || !existsSync(new URL(file, repoRoot)))) continue;
      assert.ok(matched.has(file), `${file} no longer matches; remove its allow-list entry`);
      for (const hash of hashes ?? []) {
        assert.ok(hits.some((hit) => hit.file === file && hit.sourceHash === hash), `${file} has a stale line exemption`);
      }
    }
  }
});

test("test code that names the vendor is named in TEST_ALLOW with a reason", async () => {
  const hits = (await findings()).filter((h) => h.scope === "test-code");
  const unnamed = [...new Set(hits.map((h) => h.file))].filter((f) => !TEST_ALLOW.has(f));
  assert.deepEqual(unnamed, [], "test code names the vendor without a TEST_ALLOW entry");
  assert.ok(hits.length > 0, "the scan should still reach test code");
});

test("vendor names in dated records sit under one of the documented archive roots", async () => {
  const hits = (await findings()).filter((h) => h.scope === "dated-record");
  const stray = hits.filter((h) => !frozenRootOf(h.file));
  assert.deepEqual(stray, [], "a dated record is outside the documented archive roots");
  // Reported, not pinned: every new receipt that records a removal adds to this number.
  console.log(`dated records naming the vendor: ${new Set(hits.map((h) => h.file)).size} files`);
});

test("an exemption never covers a shipped path", async () => {
  const hits = await findings();
  const shipped = hits.filter((h) => h.scope !== "product" && SHIPPED_PATH.test(h.file));
  assert.deepEqual(shipped, [], "a shipped source file was exempted from the scan");
});

test("the scan covers docs, specs, metadata and scripts", () => {
  const requiredPrefixes = [
    "docs/",
    "specs/",
    "scripts/",
    ...(isPublicSourceExport ? [] : ["website/"]),
    "packages/",
    "apps/",
    "package.json",
  ];
  for (const prefix of requiredPrefixes) {
    assert.ok(scannable.some((f) => f.startsWith(prefix)), prefix);
  }
  assert.ok(scannable.length > 3000, `scan too small: ${scannable.length} files`);
});

/**
 * The capability reference and its bundled guide copy describe what Orvlet does. Another product's name
 * may appear there only when Orvlet works with that product (imports from it, launches it, reads its files
 * or speaks its protocol); a comparator's own feature or command name presented as an Orvlet capability is
 * a finding. Each product name maps to its pattern; WORKS_WITH lists the integrations.
 */
const CAPABILITY_DOCS = [
  "docs/orvlet-capabilities.md",
  "apps/orvlet-cli/packages/orvlet-guide-plugin/skills/orvlet-guide/docs/capabilities.md",
];
const THIRD_PARTY_PRODUCTS = new Map([
  ["Antigravity", /\bAntigravity\b/],
  ["Cascade", /\bCascade\b/],
  ["Claude Code", /\bClaude Code\b/],
  ["Codex", /\bCodex\b/],
  ["Copilot", /\bCopilot\b/],
  ["Cursor", /\bCursor\b/],
  ["Gemini", /\bGemini\b/],
  ["GitKraken", /GitKraken/i],
  ["Goose", /\bGoose\b/],
  ["Hermes", /\bHermes\b/],
  ["LM Studio", /\bLM Studio\b/],
  ["Ollama", /\bOllama\b/],
  ["OpenCode", /\bOpenCode\b/],
  ["Osaurus", /osaurus/i],
  ["Sourcetree", /Sourcetree/i],
  ["Sublime Merge", /Sublime Merge/i],
  ["Tower", /\bTower\b/],
  ["Unsloth Start", /unsloth start/i],
  ["VS Code", /\bVS Code\b/],
  ["Warp", /\bWarp\b/],
  ["Windsurf", /\bWindsurf\b/],
  ["Zed", /\bZed\b/],
]);
/** Products Orvlet imports from, launches, reads the files of, or serves the protocol of. */
const WORKS_WITH = new Set([
  "Claude Code",
  "Codex",
  "Copilot",
  "Cursor",
  "Gemini",
  "Goose",
  "Hermes",
  "LM Studio",
  "Ollama",
  "OpenCode",
  "VS Code",
  "Windsurf",
  "Zed",
]);
/** A comparator's command line, address or pattern name presented as a capability. */
const COMPARATOR_PHRASES = [
  /\b(?:codex|opencode|goose|omp|osaurus|unsloth) (?:exec|cloud|apply|sandbox|execpolicy|review|mcp|mcp-server|serve|pr|run|commit|start)\b/i,
  /\bollama launch\b/i,
  /goose:\/\//i,
  /(?:^|[\s(`])\.?\/?opencode\//i,
  /(?:^|\s)\/opencode\b/i,
  /\bCodex Micro\b/,
  /Harness²/,
  /\b0\.0\.0\.0:\d+/,
];

function capabilityDocFindings(text) {
  const findings = [];
  text.split("\n").forEach((line, index) => {
    for (const [name, pattern] of THIRD_PARTY_PRODUCTS) {
      if (!WORKS_WITH.has(name) && pattern.test(line)) findings.push(`${index + 1}: ${name}: ${line.slice(0, 100)}`);
    }
    for (const pattern of COMPARATOR_PHRASES) {
      if (pattern.test(line)) findings.push(`${index + 1}: ${pattern}: ${line.slice(0, 100)}`);
    }
  });
  return findings;
}

test("the capability reference names another product only where Orvlet works with it", async () => {
  for (const file of CAPABILITY_DOCS) {
    if (!existsSync(new URL(file, repoRoot))) continue;
    const text = await readFile(new URL(file, repoRoot), "utf8");
    assert.deepEqual(capabilityDocFindings(text), [], file);
  }
  for (const name of WORKS_WITH) assert.ok(THIRD_PARTY_PRODUCTS.has(name), name);
});

test("the capability scan catches comparator feature names it is meant to catch", () => {
  const findings = capabilityDocFindings(
    [
      "- **Warp Drive Parameterized Runbook Hub** — runbooks",
      "- **Default bind 0.0.0.0:8000** — LAN exposure",
      "- **codex exec (headless)** — JSON output",
      "- **Imported Cursor chats** — works with Cursor",
      "- **Ollama server limits** — can start `ollama serve`",
    ].join("\n"),
  );
  assert.equal(findings.length, 3, findings.join("\n"));
});

test("capability totals match the internal footer and the public Guide omits it", async () => {
  const { capabilitiesVersionProblem, capabilitiesVersionLag, capabilitiesFooterVersion, sanitizeCapabilitiesDoc } = await import(
    "../scripts/build-orvlet-help-docs.mjs"
  );
  const page = (totals, stamp) =>
    `# What Orvlet can do\n\nCompiled at v493. The ledger has grown since: at ${totals} it counts 10 verified present.\n\n---\nCompiled from \`docs/orvlet-parity-ledger.html\` v493 on 2026-10-19; totals checked against ledger ${stamp}.\n`;
  const agreed = page("v1412 (2026-12-12)", "v1412 on 2026-12-12");
  assert.equal(capabilitiesFooterVersion(agreed), 1412);
  assert.equal(capabilitiesVersionProblem(agreed, "v1412"), null);
  // A later ledger seal does not fail the check; it is only a notice.
  assert.equal(capabilitiesVersionProblem(agreed, "v1413"), null);
  assert.equal(capabilitiesVersionProblem(agreed, "v9999"), null);
  assert.match(capabilitiesVersionLag(agreed, "v1413") ?? "", /v1412.*v1413/u);
  assert.equal(capabilitiesVersionLag(agreed, "v1412"), null);
  // Bumping the stamp without the totals (or the other way round) fails.
  assert.match(capabilitiesVersionProblem(page("v1412 (2026-12-12)", "v1413 on 2026-12-13"), undefined) ?? "", /v1413.*v1412/u);
  assert.match(capabilitiesVersionProblem(page("v1413 (2026-12-13)", "v1412 on 2026-12-12"), undefined) ?? "", /v1412.*v1413/u);
  assert.match(capabilitiesVersionProblem(page("v1412 (2026-12-11)", "v1412 on 2026-12-12"), undefined) ?? "", /update both/u);
  // A stamp naming a ledger newer than the manifest fails.
  assert.match(capabilitiesVersionProblem(agreed, "v1400") ?? "", /newer than/u);
  // An old footer without a totals stamp still reads, and a page without a footer fails.
  const old = "# What Orvlet can do\n\n---\nGenerated from `docs/orvlet-parity-ledger.html` v493 on 2026-10-19.\n";
  assert.equal(capabilitiesFooterVersion(old), 493);
  assert.equal(capabilitiesVersionProblem(old, "v1412"), null);
  assert.match(capabilitiesVersionProblem("# No footer\n", "v1") ?? "", /no footer/u);
  const manifestUrl = new URL("docs/parity-data/manifest.json", repoRoot);
  if (isPublicSourceExport) {
    if (existsSync(manifestUrl)) {
      const publicManifest = JSON.parse(await readFile(manifestUrl, "utf8"));
      assert.equal(publicManifest.dataVersion, "v1");
      assert.deepEqual(Object.keys(publicManifest.files ?? {}).sort(), ["data.json", "ledger.json", "versions.json"]);
    }
    assert.equal(existsSync(new URL(CAPABILITY_DOCS[0], repoRoot)), false);
    const guide = await readFile(new URL(CAPABILITY_DOCS[1], repoRoot), "utf8");
    assert.match(guide, /^# What Orvlet can do\n/u);
    assert.match(guide, /^## /mu);
    assert.equal(capabilitiesFooterVersion(guide), null);
    assert.ok(guide === sanitizeCapabilitiesDoc(guide), "the bundled guide must already be sanitized");
    return;
  }
  const dataVersion = existsSync(manifestUrl) ? JSON.parse(await readFile(manifestUrl, "utf8")).dataVersion : undefined;
  const current = await readFile(new URL("docs/orvlet-capabilities.md", repoRoot), "utf8");
  assert.equal(capabilitiesVersionProblem(current, dataVersion), null);
});
