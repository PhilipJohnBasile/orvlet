import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolveDesktopProductIdentity } from "../packages/desktop/scripts/desktop-product-identity.mjs";
import {
  readDesktopIdentityOverride,
  resolveDesktopRuntimeIdentity,
} from "../packages/desktop/scripts/desktop-runtime-identity.mjs";
import { outputBinaryName } from "../apps/orvlet-cli/packages/cli/scripts/sea-targets.mjs";
const json = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));

test("public package and CLI identities are Orvlet", async () => {
  assert.equal((await json("../package.json")).name, "orvlet");
  const desktop = await json("../packages/desktop/package.json");
  assert.equal(desktop.name, "@orvlet/desktop");
  assert.equal(desktop.productName, "Orvlet");
  const cli = await json("../apps/orvlet-cli/packages/cli/package.json");
  assert.equal(cli.name, "@orvlet/cli");
  assert.deepEqual(cli.bin, { orvlet: "./dist/orvlet-bin.cjs" });
});
test("installer and process identities do not claim the upstream app ID", () => {
  const env = { ORVLET_ENV: "production" };
  const identity = resolveDesktopProductIdentity(env);
  assert.equal(identity.productName, "Orvlet");
  assert.equal(identity.appId, "dev.orvlet.app");
  const preview = resolveDesktopProductIdentity({ ...env, ORVLET_PREVIEW_IDENTITY: "1" });
  assert.equal(preview.productName, "Orvlet Preview");
  assert.equal(preview.appId, "dev.orvlet.app.preview");
});
test("renaming a displayed app does not reset any existing profile path", () => {
  for (const [development, preview, suffix] of [
    [false, false, ""],
    [true, false, " Dev"],
    [false, true, " Preview"],
  ]) {
    assert.deepEqual(resolveDesktopRuntimeIdentity({ development, preview }), {
      applicationName: `Orvlet${suffix}`,
      storageName: `Orvlet${suffix}`,
    });
  }
  assert.deepEqual(
    resolveDesktopRuntimeIdentity({
      development: false,
      preview: false,
      applicationName: " isolated-test ",
    }),
    { applicationName: "isolated-test", storageName: "isolated-test" },
  );
});
test("desktop overrides read only the Orvlet names", () => {
  const key = "ORVLET_DESKTOP_USER_DATA_DIR";
  assert.equal(readDesktopIdentityOverride({ [key]: " /profile " }, key), "/profile");
  assert.equal(readDesktopIdentityOverride({ [key]: "" }, key), undefined);
  assert.equal(
    readDesktopIdentityOverride({ ["ZCODE" + "_DESKTOP_USER_DATA_DIR"]: "/old" }, key),
    undefined,
  );
  assert.equal(readDesktopIdentityOverride({ ORVLET_ENV: "production" }, "ORVLET_ENV"), "production");
});
test("standalone release executable names use orvlet", () => {
  assert.equal(outputBinaryName("linux-x64"), "orvlet-linux-x64");
  assert.equal(outputBinaryName("darwin-arm64"), "orvlet-darwin-arm64");
});
test("CLI help does not advertise vendor account sign-in", async () => {
  const copy = await readFile(
    new URL("../apps/orvlet-cli/packages/i18n/src/locales/en-US.ts", import.meta.url),
    "utf8",
  );
  assert.match(copy, /orvlet \[command\]/);
  const help = copy.slice(copy.indexOf("help: (version)"), copy.indexOf("  tui: {"));
  assert.doesNotMatch(help, /Z\.AI|zhipu|bigmodel|\/login|login \[zai/);
});

// ---------------------------------------------------------------------------------------------
// Upstream branding must not reach anything a user sees, installs, runs or reads.
// ---------------------------------------------------------------------------------------------

const VENDOR_BRAND = /zcode|z-code|z\.ai|zhipu|bigmodel|\bglm\b|\bzai\b/i;
const repoRoot = new URL("../", import.meta.url);
const readRepoText = (path) => readFile(new URL(path, repoRoot), "utf8");

/**
 * Source files that may name the upstream product: the one-time data migration, frozen migration history and
 * the retired hosted-account guards recorded in specs/orvlet-identity.md. These literals are matched, never
 * displayed. A new file that needs one must be added here with its reason; anything else fails the scan below.
 */
const VENDOR_TOKEN_ALLOWLIST = new Map([
  ["config/provider/orvlet-builtin.json", "opt-in z.ai and BigModel API provider templates (third-party providers, row v829); off until the user adds a key"],
  ["apps/orvlet-cli/packages/adapters/src/auth/pre-rename-credential-secret.ts", "frozen key-derivation prefix; only reads enc:v1 records written before the rename"],
  ["packages/services/src/credential/providers/preRenameCredentialSecret.ts", "frozen key-derivation prefix; only reads enc:v1 records written before the rename (then re-encrypted with OS storage)"],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0020-provider-model-selection.ts", "frozen migration SQL for retired provider ids"],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0021-legacy-provider-model-casing.ts", "frozen migration SQL for stored model ids"],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0022-backfilled-session-reasoning.ts", "frozen migration SQL for retired provider ids"],
  ["apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations/0023-retired-identifier-cleanup.ts", "one-time data migration of pre-rename values"],
  ["packages/provider/src/config/schema.ts", "retired hosted-account access types (credential-safety guard)"],
  ["packages/services/src/data-migration/retiredIdentifierFileMigration.ts", "one-time data migration backup suffix"],
  ["packages/services/src/data-migration/retiredIdentifierRewrite.ts", "one-time data migration of pre-rename values"],
  ["packages/services/src/session/tasksDatabase/legacy-account-model-id-case-v3.ts", "frozen migration SQL"],
  ["packages/services/src/session/tasksDatabase/provider-selection-v2.ts", "frozen migration mapping"],
  ["packages/services/src/session/tasksDatabase/retired-identifier-cleanup-v4.ts", "one-time data migration of pre-rename values"],
  // "Kept" third-party references (specs/orvlet-identity.md, "Vendor tokens: what is renamed and what stays").
  ["scripts/release-stage.mjs", "upstream copyright attribution in the release provenance record (license preservation)"],
  ["scripts/provenance-report.mjs", "reports the upstream import boundary for IP provenance (license preservation)"],
  ["packages/ui/src/settings/model-library/hf2000QualificationData.ts", "frozen audit table of third-party Hugging Face repository ids"],
  ["scripts/required-checks.mjs", "matcher for the third-party GLM open-weights model family (a model name, not product identity)"],
  ["scripts/trending-model-families.mjs", "matcher and label for the third-party GLM open-weights model family (a model name, not product identity)"],
  ["scripts/build-orvlet-help-docs.mjs", "exclusion filter that drops paragraphs naming these vendors from bundled help"],
  ["scripts/public-ledger.mjs", "renames and withholds upstream identity when generating the public contributor ledger"],
  ["packages/services/src/second-look/secondOpinion.ts", "model-family matcher for third-party model ids, GLM included (a model name, not product identity)"],
  ["packages/shared/src/family-health-board.ts", "model-family label rules for third-party model families, GLM included (a model name, not product identity)"],
  ["scripts/capture-cli-no-call-home.mjs", "forbidden-vendor matcher for the no-call-home capture audit (detects these vendors' endpoints; never contacts them)"],
]);

/**
 * The narrow conversation-import exception (specs/orvlet-identity.md, "Exception: importing conversations from an
 * installed ZCode"). Readers may hold the legacy data paths and cite the upstream format; label files may only
 * show the `ZCode` import-source label; plumbing files may only name the `zcode` source kind.
 */
const CONVERSATION_IMPORT_READERS = new Set([
  "packages/services/src/orvlet-agent/claudeCodeSessionDiscovery.ts",
  "packages/services/src/orvlet-agent/zcodeSessionDatabase.ts",
  "packages/shared/src/conversation-import-sources.ts",
]);
const CONVERSATION_IMPORT_LABEL_FILES = new Set([
  "packages/services/src/orvlet-agent/claudeCodeSessionImportWizard.ts",
  "packages/services/src/orvlet-agent/conversationImportWizardParts.ts",
  "packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts",
  "packages/shared/src/claude-code-session-import-wizard.ts",
  "packages/shared/src/task-bundle.ts",
  "packages/ui/src/settings/ConversationImportSourcePicker.tsx",
  "packages/ui/src/settings/ConversationImportWizard.tsx",
]);
/** Message-catalog keys that may name the ZCode import source (and nothing else). */
const CONVERSATION_IMPORT_MESSAGE_KEYS = ["onboarding.stepDescription.conversations"];
/** The only upstream spelling an import-source label may use. */
const IMPORT_SOURCE_LABEL = /zcode/gi;
const UI_MESSAGE_CATALOG = "packages/ui/src/i18n/locales/en-US.ts";
/**
 * The UI catalog without the listed import-step messages, after asserting each exists and names the ZCode import
 * source by that label only.
 */
function withoutImportSourceMessages(catalog) {
  let text = catalog;
  for (const key of CONVERSATION_IMPORT_MESSAGE_KEYS) {
    const entry = new RegExp(`\\s*"${key.replaceAll(".", "\\.")}":\\s*\\n?\\s*"((?:[^"\\\\]|\\\\.)*)",`);
    const match = text.match(entry);
    assert.ok(match, `${key} exists`);
    assert.doesNotMatch(match[1].replace(IMPORT_SOURCE_LABEL, ""), VENDOR_BRAND, key);
    text = text.replace(match[0], "");
  }
  return text;
}
/** A legacy ZCode data path (`".zcode"`, `~/.zcode/...`, `.zcode-bak`). */
const LEGACY_ZCODE_PATH = /(?:["'`]|~\/)\.zcode(?:-bak)?\b/;

const SHIPPED_SOURCE_ROOTS = ["apps/", "config/", "packages/", "public/", "scripts/"];
const SHIPPED_TEXT_EXTENSION = /\.(?:[cm]?[jt]sx?|json|html|plist|ya?ml|svg|css|txt|sh|ps1|desktop)$/i;
const NON_SHIPPED_PATH = /(?:^|\/)(?:node_modules|dist|test|tests|__tests__)\/|\.test\.[^/]+$|\.md$/;

// Files with reviewed model attribution, comparator data, or historical compatibility literals.
// The digest covers every matching line, so new brand references cannot inherit the exception.
const REVIEWED_BRAND_LINES = new Map([
  ["apps/orvlet-cli/packages/cli/src/owner-preflight-command.ts", ["owner preflight rejects local checkpoint names in shareable evidence", "e1c4790c875657176f9fd0b1b9ba1b3cc51b6d1d9dd473f02094fc3581a3edae"]],
  ["packages/services/src/model-comparisons/councilKish.ts", ["compares model families in council results", "1af47d2f6d8266579380fd931e82337c8a3fa4fa3eec7b8ab8b97d71e93ea14a"]],
  ["packages/services/src/session/appControlIdempotency.ts", ["reads historical artifact URLs from persisted task output", "ac359b9c6d2c741cc955f64a0f215ee34f168d8a6580238a864536080b92ed0e"]],
  ["packages/shared/src/cli-and-ops/harness-presets-and-telemetry.ts", ["records model-family compatibility observations from harness comparisons", "29e954c03fbabcf1aadc451da68a7601dd6f1b439407ef136ec50bb4d5d31f89"]],
  ["packages/shared/src/media-tool-routes.ts", ["model name and route identifier for the existing local image model", "67d3fa73851d0566b7a2103413da7d4dbc5d1f129bfca6057223a144125bfe9d"]],
  ["packages/shared/src/model-display-name.ts", ["formats existing provider identifiers for model selections", "706cdf189608e518af92528ff907270fd161c9b284d03e37e8a1af3e6f3d5d28"]],
  ["packages/shared/src/quant-advisor-v3.ts", ["recognizes architecture names for quantization comparisons", "a0dbc48c562949ca8a57c83449751c1632f7507c8e59fdfc147f7682f3063a02"]],
  ["packages/shared/src/speed-quality-frontier-snapshot.ts", ["historical speed and quality benchmark snapshot", "c0652d9ee3304accc0849ad1a31db373e00252e0cd17f80bddd403246c56c65d"]],
  ["packages/ui/src/components/ui/modelBrandCatalog.ts", ["resolves historical model and provider aliases for the model-family monogram", "3800a49df34188164301e2a6cb99098e883bfd9005fd4be7fb27734c603ed212"]],
  ["packages/ui/src/settings/model-library/exploreModelMeta.ts", ["matches the model publisher and family in discovery results", "9d6864c974633fc735019753d4f418bbad6757be5a73ec89a3ad0057c1137d93"]],
  ["scripts/family-eval/families/glm.json", ["pins exact evaluation checkpoint identifiers", "44f03f171dae6cda203e1d0203c2479420c34bd0c67f34ef76a6b1ce234ef0c4"]],
  ["scripts/family-eval/families/vision-2989.json", ["pins exact evaluation checkpoint identifiers", "7e531ab36ec4c119c675f4e14cfdff671229f1f1052f79d6ad81b54275a1eb49"]],
  ["scripts/family-eval/families/vision.json", ["pins exact evaluation checkpoint identifiers", "abacbefa6712e96fe903350eeed912493f48af1e55e4a0dfed3dea58f86134af"]],
  ["scripts/family-eval/fit-manifest.mjs", ["resolves benchmark checkpoints by exact publisher identifier", "81eb58715574b21ddf33025a7047162db5ee84a6c591c692ab34782b01ff1c72"]],
  ["scripts/family-matrix/checkpoints.json", ["pins exact comparison matrix checkpoints", "2f20ac6ae02db63211c790dac25fe5a799f65eb9c5c2629f145dd14471d5f87b"]],
  ["scripts/family-matrix/matrix.mjs", ["enumerates families for benchmark comparisons", "11d0fa6004dec44bd51995966c438ceb7e55c7b869f0f40d9ea79990bdb2fbbd"]],
  ["scripts/family-matrix/trending-coverage.mjs", ["normalizes external benchmark model labels", "6128742d2ddfa438fadabf8d9fd0fdfd77ab3ae3fe55d2a92a72ad988e79a265"]],
  ["scripts/family-matrix/trending-identity.mjs", ["groups external benchmark candidates by model family", "d8e05e85cbc8c66d9a70bd4e9d8c2e632e9d81becbacae0bcd658ce0434943e7"]],
  ["scripts/lib/speed-quality-frontier-receipts.mjs", ["projects historical benchmark records into the comparison snapshot", "4fb0b0486ff59710ca5135ba53a903698949443b2fce9f61584e24fb1e6e8d73"]],
  ["scripts/owner-unblock-preflight.mjs", ["owner preflight rejects local checkpoint names in shareable evidence", "e1c4790c875657176f9fd0b1b9ba1b3cc51b6d1d9dd473f02094fc3581a3edae"]],
  ["scripts/qualification/run-m5max-v1336-sweep.mjs", ["pins a checkpoint for the recorded benchmark sweep", "720c66ed1292d577530a95f01485c88b54f21fe5117f472a7ebfd1634c27cd6b"]],
  ["scripts/qualification/run-single-sort-owner-row3247.mjs", ["selects model-family cells for the cache comparison", "e133be67452de1468c137ec45a87ec7cc495eeaaa1b675fda3496d534aa30251"]],
  ["scripts/qualification/run-single-sort-real-checkpoint-row3247.mjs", ["pins the checkpoint for the cache comparison", "721a7d2e872293165dc566b8ccf851eb1553fb778f81de8b0b219b2f08e98fc7"]],
]);

test("shipped source names the upstream product only in allowlisted compatibility readers", async () => {
  const { execFileSync } = await import("node:child_process");
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(
      (file) =>
        SHIPPED_SOURCE_ROOTS.some((root) => file.startsWith(root)) &&
        SHIPPED_TEXT_EXTENSION.test(file) &&
        !NON_SHIPPED_PATH.test(file),
    );
  const offenders = [];
  const reviewed = new Set();
  for (const file of files) {
    let text;
    try {
      text = await readRepoText(file);
    } catch {
      continue; // deleted in the working tree
    }
    if (file === UI_MESSAGE_CATALOG) text = withoutImportSourceMessages(text);
    if (!VENDOR_BRAND.test(text) || VENDOR_TOKEN_ALLOWLIST.has(file) || CONVERSATION_IMPORT_READERS.has(file)) continue;
    // Import plumbing and labels may name only the ZCode source, never another upstream name.
    if (CONVERSATION_IMPORT_LABEL_FILES.has(file) && !VENDOR_BRAND.test(text.replace(IMPORT_SOURCE_LABEL, ""))) continue;
    const exemption = REVIEWED_BRAND_LINES.get(file);
    if (exemption) {
      const lines = text.split("\n").filter((line) => VENDOR_BRAND.test(line)).map((line) => line.trim());
      const hash = createHash("sha256").update(lines.join("\n")).digest("hex");
      if (hash === exemption[1]) {
        reviewed.add(file);
        continue;
      }
    }
    offenders.push(file);
  }
  assert.deepEqual(offenders, [], "upstream brand tokens found outside the compatibility allowlist");
  const isPublicSourceExport =
    existsSync(new URL("export-manifest.json", repoRoot)) && !existsSync(new URL("website", repoRoot));
  assert.deepEqual(
    [...REVIEWED_BRAND_LINES.keys()].filter(
      (file) => !reviewed.has(file) && (!isPublicSourceExport || existsSync(new URL(file, repoRoot))),
    ),
    [],
    "reviewed brand exemptions must match current source",
  );
});

test("legacy ZCode data paths occur only in the conversation-import reader and the data migration", async () => {
  const { execFileSync } = await import("node:child_process");
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter(
      (file) =>
        SHIPPED_SOURCE_ROOTS.some((root) => file.startsWith(root)) &&
        SHIPPED_TEXT_EXTENSION.test(file) &&
        !NON_SHIPPED_PATH.test(file),
    );
  const holders = [];
  for (const file of files) {
    let text;
    try {
      text = await readRepoText(file);
    } catch {
      continue;
    }
    if (LEGACY_ZCODE_PATH.test(text) && !VENDOR_TOKEN_ALLOWLIST.has(file)) holders.push(file);
  }
  assert.deepEqual(holders.filter((file) => !CONVERSATION_IMPORT_READERS.has(file)), []);
  // The exception is not vacuous: the reader still holds the default roots.
  assert.ok(holders.includes("packages/services/src/orvlet-agent/claudeCodeSessionDiscovery.ts"));
});

test("user-visible copy never names the upstream product", async () => {
  for (const path of [
    "packages/ui/src/i18n/locales/en-US.ts",
    "apps/orvlet-cli/packages/i18n/src/locales/en-US.ts",
    "packages/shared/src/desktopMenu.ts",
    "packages/desktop/src/main/about.ts",
    "packages/desktop/src/main/aboutWindow.ts",
    "packages/desktop/src/main/desktopApplicationMenu.ts",
    "packages/desktop/src/renderer/index.html",
    "packages/web/index.html",
    "apps/orvlet-cli/packages/tui/src/app-empty-transcript.tsx",
    "apps/orvlet-cli/packages/tui/src/app-retro-banner.ts",
  ]) {
    const text = await readRepoText(path);
    assert.doesNotMatch(path === UI_MESSAGE_CATALOG ? withoutImportSourceMessages(text) : text, VENDOR_BRAND, path);
  }
});

test("the TUI banner spells Orvlet, not the upstream wordmark", async () => {
  // The splash moved into app-retro-banner.ts (specs/tui-retro-look.md); the empty transcript draws it.
  const transcript = await readRepoText("apps/orvlet-cli/packages/tui/src/app-empty-transcript.tsx");
  assert.match(transcript, /ORVLET_BLOCK_LOGO/);
  for (const path of [
    "apps/orvlet-cli/packages/tui/src/app-empty-transcript.tsx",
    "apps/orvlet-cli/packages/tui/src/app-retro-banner.ts",
  ]) {
    // First row of the retired ZCODE block-letter banner.
    assert.ok(!(await readRepoText(path)).includes("███████╗ ██████╗ ██████╗ ██████╗ ███████╗"), path);
  }
  const banner = await readRepoText("apps/orvlet-cli/packages/tui/src/app-retro-banner.ts");
  assert.ok(banner.includes("██████╗ ██████╗ ██╗   ██╗██╗     ███████╗████████╗"));
});

test("sidebar footer is an app menu, not a vendor account trigger", async () => {
  const footer = await readRepoText("packages/ui/src/WorkspaceSidebarFooter.tsx");
  assert.match(footer, /TID_APP_MENU_TRIGGER/);
  assert.doesNotMatch(footer, /TID_LOGIN|AvatarFallback/);
  const testIds = await readRepoText("packages/shared/src/test-ids.ts");
  assert.doesNotMatch(testIds, /login-trigger|TID_LOGIN_|TID_OAUTH_/);
});

test("electron-builder product strings do not carry upstream branding", async () => {
  const { default: config } = await import("../packages/desktop/electron-builder.config.js");
  const hits = [];
  const walk = (value, path) => {
    if (typeof value === "string") {
      if (VENDOR_BRAND.test(value)) hits.push(path);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    }
  };
  walk(config, "config");
  assert.deepEqual(hits, []);
  assert.deepEqual(config.protocols[0].schemes, ["orvlet"]);
  assert.doesNotMatch(config.productName, VENDOR_BRAND);
  assert.doesNotMatch(config.protocols[0].name, VENDOR_BRAND);
});

test("web favicons are the Orvlet app mark", async () => {
  const bytes = (path) => readFile(new URL(path, repoRoot));
  assert.deepEqual(
    await bytes("packages/web/public/favicon.ico"),
    await bytes("public/logo/icons/icon.ico"),
  );
  const inline = (await readRepoText("packages/web/index.html")).match(/data:image\/png;base64,([^"]+)"/)?.[1];
  assert.equal(inline, (await bytes("packages/desktop/build/icons/32x32.png")).toString("base64"));
});

// ---------------------------------------------------------------------------------------------
// Every drawn logo comes from packages/desktop/build/icon-source.svg (specs/orvlet-identity.md, "Brand assets").
// ---------------------------------------------------------------------------------------------

/** Path data of the retired upstream "Z" letterform, in every spelling it shipped with. */
const RETIRED_Z_MARK = [
  "0 0 256 218",
  "M256 0.130127",
  "M134.4 0.130152",
  "M121.601 217.732",
  "M416.94 21L165.546",
];

test("launch surfaces draw the Orvlet mark generated from icon-source.svg, never the retired Z", async () => {
  const brand = await import("../packages/desktop/scripts/brand-assets.mjs");
  const { main } = await brand.readBrandSources();
  const expected = await brand.renderBrandTextArtifacts();
  for (const [path, text] of expected) {
    assert.equal(await readRepoText(path), text, `${path} is stale: run pnpm --filter @orvlet/desktop brand:generate`);
  }
  // The pre-bundle startup shells and the About window each carry exactly one generated app icon.
  for (const target of brand.INLINE_APP_ICON_TARGETS) {
    const region = brand.extractGeneratedRegion(await readRepoText(target.path));
    assert.ok(region, `${target.path} lost its generated app-icon region`);
    for (const shape of main.shapes) {
      for (const [name, value] of Object.entries(shape.attributes)) {
        if (name === "fill" || name === "stroke") continue;
        assert.ok(region.includes(`${name}="${value}"`), `${target.path} does not draw ${shape.tag} ${name}=${value}`);
      }
    }
  }
  // The React mark and the startup badge render from the generated geometry, not a hand-copied path.
  const logo = await readRepoText("packages/ui/src/components/ui/OrvletLogo.tsx");
  assert.match(logo, /from "@\/components\/ui\/orvletMarkGeometry\.generated\.js"/);
  assert.match(await readRepoText("packages/ui/src/root/RootStartupLoading.tsx"), /<OrvletAppIcon\b/);
  // The draft heading is plain text since the 2026-12-13 calm retune (DESIGN.md "Typography"); no app tile above it.
  assert.doesNotMatch(await readRepoText("packages/ui/src/v4/ConversationDraftEmptyState.tsx"), /<OrvletAppIcon\b/);
  assert.match(await readRepoText("packages/ui/src/onboarding/OnboardingWelcomeView.tsx"), /<OrvletAppIcon\b/);
  for (const path of [
    "packages/desktop/src/renderer/index.html",
    "packages/web/index.html",
    "packages/desktop/src/main/aboutWindow.ts",
    "packages/ui/src/root/RootStartupLoading.tsx",
    "packages/ui/src/components/ui/OrvletLogo.tsx",
    "packages/ui/src/v4/ConversationDraftEmptyState.tsx",
    "packages/ui/src/onboarding/OnboardingWelcomeView.tsx",
    "packages/ui/src/assets/brand/logo-orvlet.svg",
    "packages/desktop/build/icon-source.svg",
  ]) {
    const text = await readRepoText(path);
    for (const signature of RETIRED_Z_MARK) assert.ok(!text.includes(signature), `${path} still draws the retired Z mark`);
  }
});

test("the small-size logo source is drawn for the current icon source", async () => {
  // readBrandSources throws when icon-source-small.svg records a different icon-source.svg hash.
  const { readBrandSources } = await import("../packages/desktop/scripts/brand-assets.mjs");
  await readBrandSources();
});

test("the macOS menu-bar template image exists at Retina size with an alpha channel", async () => {
  // Template images must be black plus alpha; generate-brand-assets.mjs paints the mark #000000 on transparency.
  const bytes = await readFile(new URL("packages/desktop/build/trayTemplate@2x.png", repoRoot));
  // PNG IHDR: 32x32, 8-bit RGBA.
  assert.equal(bytes.readUInt32BE(16), 32);
  assert.equal(bytes.readUInt32BE(20), 32);
  assert.equal(bytes[24], 8);
  assert.equal(bytes[25], 6);
});
