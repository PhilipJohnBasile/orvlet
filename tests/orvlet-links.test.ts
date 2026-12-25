// Run with: pnpm exec tsx --test tests/orvlet-links.test.ts
// specs/orvlet-links.md: parsing and validation of orvlet://recipe and orvlet://extension/install
// links (including malicious payloads), Copy link, the server entry a confirmed link writes, and
// Main's per-window queue.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ORVLET_LINK_MAX_LENGTH,
  buildMcpServerConfigFromLink,
  buildRecipeShareLink,
  isOrvletShareLinkUrl,
  parseOrvletShareLink,
  type OrvletExtensionLink,
} from "../packages/shared/src/orvlet-links.ts";
import type { RecipeDefinition } from "../packages/shared/src/recipes.ts";
import { readFileSync } from "node:fs";
import {
  MAX_PENDING_SHARE_LINKS,
  createOrvletShareLinkQueue,
} from "../packages/desktop/src/main/orvletShareLinkQueue.ts";
import { patchDevElectronInfoPlist } from "../packages/desktop/scripts/devElectronAppBundle.mjs";
import { decideProtocolClientRegistration } from "../packages/desktop/src/main/desktopProtocolClientRegistration.ts";

const recipe: RecipeDefinition = {
  version: 1,
  title: "Add unit tests",
  description: "Write tests for one module.",
  prompt: "Write unit tests for {{module}}.",
  parameters: [{ key: "module", type: "string", required: true }],
  successCheck: { command: "pnpm test", maxRetries: 1 },
};

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function recipeLink(value: unknown, extra = ""): string {
  return `orvlet://recipe?config=${b64url(JSON.stringify(value))}${extra}`;
}

function expectError(url: string, pattern: RegExp): void {
  const result = parseOrvletShareLink(url);
  assert.equal(result.ok, false, `expected ${url.slice(0, 120)} to be refused`);
  if (!result.ok) assert.match(result.error, pattern);
}

function extension(url: string): OrvletExtensionLink {
  const result = parseOrvletShareLink(url);
  assert.ok(result.ok, result.ok ? "" : result.error);
  assert.equal(result.link.kind, "extension");
  return result.link as OrvletExtensionLink;
}

test("a recipe link round-trips through Copy link and validates with the recipe schema", () => {
  const built = buildRecipeShareLink(recipe, "add-tests");
  assert.ok(built.ok);
  assert.ok(isOrvletShareLinkUrl(built.url));
  const parsed = parseOrvletShareLink(built.url);
  assert.ok(parsed.ok);
  assert.equal(parsed.link.kind, "recipe");
  if (parsed.link.kind !== "recipe") return;
  assert.equal(parsed.link.name, "add-tests");
  assert.deepEqual(parsed.link.recipe, recipe);
  // Without a name the title's slug is used; alternative spellings of the route are the same link.
  const noName = parseOrvletShareLink(recipeLink(recipe));
  assert.ok(noName.ok && noName.link.kind === "recipe" && noName.link.name === "add-unit-tests");
  assert.ok(parseOrvletShareLink(`orvlet:recipe?config=${b64url(JSON.stringify(recipe))}`).ok);
});

test("recipe links with invalid or dangerous content are refused", () => {
  expectError("orvlet://recipe", /no recipe data/);
  expectError("orvlet://recipe?config=***", /base64url/);
  expectError(`orvlet://recipe?config=${b64url("{not json")}`, /not valid JSON/);
  expectError(`orvlet://recipe?config=${Buffer.from([0xff, 0xfe, 0x00]).toString("base64url")}`, /not valid JSON/);
  expectError(recipeLink({ ...recipe, extra: true }), /unknown key/);
  expectError(recipeLink({ ...recipe, settings: { mode: "yolo" } }), /settings\.mode/);
  expectError(recipeLink({ ...recipe, prompt: "Hello {{undeclared}}" }), /undeclared/);
  expectError(recipeLink({ ...recipe, successCheck: { command: "rm -rf {{module}}" } }), /check command/);
  expectError(recipeLink(recipe, "&name=../evil"), /recipe name/);
  expectError(recipeLink(recipe, "&name=a&name=b"), /repeats the field "name"/);
  expectError(recipeLink(recipe, "&run=1"), /unknown field "run"/);
  // Oversized payloads are refused before decoding.
  const huge = { ...recipe, prompt: "x".repeat(70 * 1024) };
  expectError(recipeLink(huge), /larger than 64 KiB|longer than/);
  expectError(`orvlet://recipe?config=${"A".repeat(ORVLET_LINK_MAX_LENGTH)}`, /longer than 96 KiB/);
});

test("an extension link keeps the exact command, arguments and variable names", () => {
  const link = extension(
    "orvlet://extension/install?name=GitHub%20tools&id=github&cmd=npx&arg=-y&arg=%40modelcontextprotocol%2Fserver-github&env=GITHUB_TOKEN%3DA%20personal%20access%20token&description=Issues%20and%20PRs",
  );
  assert.equal(link.serverName, "github");
  assert.equal(link.displayName, "GitHub tools");
  assert.deepEqual(link.server, {
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envKeys: [{ name: "GITHUB_TOKEN", description: "A personal access token" }],
  });
  assert.deepEqual(link.notices, []);
  // Goose-style route and default server name from the display name.
  const short = extension("orvlet://extension?name=My%20Server!&cmd=uvx&arg=mcp-server-time");
  assert.equal(short.serverName, "my-server");
  // An unusual launcher is accepted with a note, an absolute path too.
  assert.equal(extension("orvlet://extension?name=x&cmd=bash&arg=-c").notices.length, 1);
  assert.match(extension("orvlet://extension?name=x&cmd=%2Fopt%2Fbin%2Fserver").notices[0] ?? "", /fixed path/);
});

test("the server entry of a confirmed link takes values only from the user and starts off", () => {
  const link = extension("orvlet://extension?name=x&id=x&cmd=npx&arg=srv&env=API_KEY&env=REGION");
  assert.deepEqual(buildMcpServerConfigFromLink(link, { API_KEY: "typed", OTHER: "ignored" }, false), {
    type: "stdio",
    command: "npx",
    args: ["srv"],
    env: { API_KEY: "typed" },
    enabled: false,
  });
  const remote = extension("orvlet://extension/install?name=Docs&url=https%3A%2F%2Fmcp.example.com%2Fmcp&transport=sse");
  assert.deepEqual(buildMcpServerConfigFromLink(remote, {}, true), {
    type: "sse",
    url: "https://mcp.example.com/mcp",
    enabled: true,
  });
});

test("malicious extension links are refused", () => {
  expectError("orvlet://extension?cmd=npx", /no name/);
  expectError("orvlet://extension?name=x", /neither a command nor a server URL/);
  expectError("orvlet://extension?name=x&cmd=npx&url=https%3A%2F%2Fa.example", /both a command and a server URL/);
  expectError("orvlet://extension?name=x&cmd=sh%20-c%20id", /one program/);
  expectError("orvlet://extension?name=x&cmd=..%2F..%2Fbin%2Fsh", /program name/);
  expectError("orvlet://extension?name=x&cmd=%2Fbin%2F..%2Fbin%2Fsh", /plain absolute path/);
  expectError("orvlet://extension?name=x&cmd=npx&arg=a%0Ab", /control characters/);
  expectError("orvlet://extension?name=x%00y&cmd=npx", /control characters/);
  expectError("orvlet://extension?name=x&cmd=npx&env=NODE_OPTIONS", /may not set the environment variable NODE_OPTIONS/);
  expectError("orvlet://extension?name=x&cmd=npx&env=DYLD_INSERT_LIBRARIES", /DYLD_INSERT_LIBRARIES/);
  expectError("orvlet://extension?name=x&cmd=npx&env=path", /PATH|path/);
  expectError("orvlet://extension?name=x&cmd=npx&env=A&env=A", /twice/);
  expectError("orvlet://extension?name=x&cmd=npx&env=1BAD", /not a valid environment variable/);
  expectError(`orvlet://extension?name=x&cmd=npx${"&arg=a".repeat(65)}`, /more than 64 arguments/);
  expectError("orvlet://extension?name=x&id=node_repl&cmd=npx", /reserved/);
  expectError("orvlet://extension?name=x&id=Bad%20Name&cmd=npx", /server name/);
  expectError("orvlet://extension?name=x&url=http%3A%2F%2Fevil.example%2Fmcp", /https/);
  expectError("orvlet://extension?name=x&url=https%3A%2F%2Fuser%3Apass%40a.example", /user name or password/);
  expectError("orvlet://extension?name=x&url=file%3A%2F%2F%2Fetc%2Fpasswd", /https/);
  expectError("orvlet://extension?name=x&url=https%3A%2F%2Fa.example&arg=x", /only allowed with a command/);
  expectError("orvlet://extension?name=x&cmd=npx&transport=http", /stdio/);
  expectError("orvlet://extension?name=x&cmd=npx&autostart=1", /unknown field/);
  expectError("orvlet://extension?name=x&name=y&cmd=npx", /repeats the field "name"/);
  // Plain http is accepted only for this Mac, with a note.
  assert.match(extension("orvlet://extension?name=x&url=http%3A%2F%2F127.0.0.1%3A8080%2Fmcp").notices[0] ?? "", /this Mac/);
});

test("other orvlet:// links are left to their own handlers", () => {
  assert.equal(isOrvletShareLinkUrl("orvlet://workspace/open?path=%2Ftmp"), false);
  assert.equal(isOrvletShareLinkUrl("https://recipe?config=x"), false);
  const unknown = parseOrvletShareLink("orvlet://settings/reset");
  assert.ok(!unknown.ok && "unsupported" in unknown);
  expectError("orvlet://user:pw@recipe?config=x", /unexpected form/);
  expectError("not a url", /not a valid URL/);
});

test("Main queues links per window, bounded, and hands a closed window's links to the next one", () => {
  let clock = 1_000;
  const queue = createOrvletShareLinkQueue({ now: () => clock++ });
  const valid = buildRecipeShareLink(recipe);
  assert.ok(valid.ok);
  const first = queue.enqueue(valid.url, 7);
  assert.equal(first.result.ok, true);
  const invalid = queue.enqueue("orvlet://extension?cmd=npx", 8);
  assert.equal(invalid.result.ok, false);
  const unaddressed = queue.enqueue(valid.url);
  // Window 8 gets its own link and the unaddressed one; window 7's link waits for window 7.
  assert.deepEqual(queue.take(8).map((entry) => entry.id), [invalid.id, unaddressed.id]);
  assert.equal(queue.size, 1);
  queue.clearWindow(7);
  assert.deepEqual(queue.take(9).map((entry) => entry.id), [first.id]);
  for (let index = 0; index < MAX_PENDING_SHARE_LINKS + 5; index += 1) queue.enqueue(valid.url, 3);
  assert.equal(queue.size, MAX_PENDING_SHARE_LINKS);
  // The link shown as the source is cut to 4 KiB.
  const long = queue.enqueue(`orvlet://extension?name=x&cmd=npx&description=${"d".repeat(5_000)}`, 3);
  assert.ok(long.url.length <= 4_097);
});

test("only the packaged app declares and registers the orvlet scheme", () => {
  const config = readFileSync(new URL("../packages/desktop/electron-builder.config.js", import.meta.url), "utf8");
  assert.match(config, /protocols: \[\s*\{[^}]*schemes: \["orvlet"\]/);
  const devPlist = patchDevElectronInfoPlist(`<?xml version="1.0"?><plist><dict>
<key>CFBundleDisplayName</key><string>Electron</string>
<key>CFBundleIdentifier</key><string>com.github.Electron</string>
<key>CFBundleName</key><string>Electron</string>
</dict></plist>`);
  assert.doesNotMatch(devPlist, /CFBundleURLTypes|<string>orvlet<\/string>/);
  const never = () => {
    throw new Error("a development run must not ask LaunchServices");
  };
  assert.deepEqual(decideProtocolClientRegistration({ isPackaged: false, env: {}, isAlreadyDefault: never }), {
    register: false,
    reason: "development",
  });
  assert.deepEqual(decideProtocolClientRegistration({ isPackaged: true, env: {}, isAlreadyDefault: () => false }), {
    register: true,
    reason: "packaged",
  });
});
