import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { analyzeBrowserSiteCell, inspectBrowserPrivatePathCell, inspectBrowserSiteCell, resolveBrowserSiteCandidate } from "../src/permission/browser-site-cell.js";
import {
  applyPrivateStatePermission,
  PRIVATE_STATE_RULE_ID,
  resolvePrivateStateTargets,
  UNCHECKABLE_PATH_MARKER,
  WORKSPACE_MOVED_MARKER,
} from "../src/tool/executor/private-state-permission.js";

const NODE_TOOL = "mcp__node_repl__js";
// Synthetic loopback URLs; the trusted browser bootstrap and tab operations mirror the public runtime path.
async function recordedBrowserCell(): Promise<string> {
  const code = "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;\nif (!browserPluginRoot) throw new Error(\"Browser plugin root is unavailable in the node_repl host\");\nconst { join } = await import(\"node:path\");\nconst { pathToFileURL } = await import(\"node:url\");\nconst clientUrl = pathToFileURL(join(browserPluginRoot, \"scripts\", \"browser-client.mjs\")).href;\nconst { setupBrowserRuntime } = await import(clientUrl);\nawait setupBrowserRuntime({ globals: globalThis });\nconst browser = await agent.browsers.get(\"iab\");\nconst tab0=await browser.tabs.new();\nawait tab0.goto(\"http://127.0.0.1:4317/A\");\nnodeRepl.write(\"ROW950_DOM_0:\"+await tab0.playwright.domSnapshot());\nconst tab1=await browser.tabs.new();\nawait tab1.goto(\"http://127.0.0.1:4317/B\");\nnodeRepl.write(\"ROW950_DOM_1:\"+await tab1.playwright.domSnapshot());\nnodeRepl.write(\"ROW950_TABS:\"+JSON.stringify([{id:tab0.id,url:await tab0.url()},{id:tab1.id,url:await tab1.url()}]));";
  assert.equal(inspectBrowserSiteCell(code).ok, true);
  return code;
}

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-browser-private-state-")));
  const home = join(base, "home");
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "credentials.json"), "SYNTHETIC-EMPTY-TEST\n");
  await writeFile(join(workspace, "note.txt"), "Ordinary private test fixture\n");
  const env = { HOME: home, ORVLET_STORAGE_DIR: join(home, ".orvlet") };
  const deps = {
    getWorkingDirectory: () => workspace,
    getWorkspaceRoot: () => workspace,
    externalDirectoryExemptions: { readWrite: [], readOnly: [join(home, ".orvlet")] },
    fileSystemPort: createNodeFileSystemAdapter(),
  };
  const targets = (input: unknown, tool = NODE_TOOL) => resolvePrivateStateTargets(deps, tool, input, env);
  return { base, home, workspace, targets, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test("browser-only bootstrap cell reaches normal approval rather than whole-program filename denial", async () => {
  const f = await fixture();
  try {
    const code = await recordedBrowserCell();
    const targets = await f.targets({ code, title: "Create and read only the private loopback PiP pages" });
    assert.deepEqual(targets, [], "Actual valid browser cell must not be interpreted as one filename");
    const approval = { mode: "auto" as const, ruleId: "browser.normalApproval", riskLevel: "high" as const, decision: "ask" as const, allowed: false, escalated: false, reason: "Normal scoped browser approval" };
    assert.equal(applyPrivateStatePermission(approval, targets), approval, "Classification cannot auto-approve Browser Use");
  } finally { await f.cleanup(); }
});

test("browser-only code literals protect private paths, file URIs and case-insensitive spellings", async () => {
  const f = await fixture();
  try {
    for (const path of [join(f.home, ".orvlet/v2/credentials.json"), `file://${f.home}/.orvlet/v2/credentials.json`, join(f.home, ".OrVlEt/v2/CREDENTIALS.JSON")]) {
      const targets = await f.targets({ code: `nodeRepl.write(${JSON.stringify(path)});` });
      assert.ok(targets.length > 0);
      const denied = applyPrivateStatePermission({ mode: "auto", ruleId: "test.allow", riskLevel: "high", decision: "allow", allowed: true, escalated: false }, targets);
      assert.equal(denied.decision, "deny");
      assert.equal(denied.ruleId, PRIVATE_STATE_RULE_ID);
    }
  } finally { await f.cleanup(); }
});

test("all extra and nested non-code arguments keep their existing private-path guard", async () => {
  const f = await fixture();
  try {
    const code = await recordedBrowserCell();
    for (const extra of [{ title: join(f.home, ".orvlet/v2/credentials.json") }, { extra: { uri: `file://${f.home}/.orvlet/v2/credentials.json` } }, { extra: { code: join(f.home, ".orvlet/v2/credentials.json") } }]) {
      assert.ok((await f.targets({ code, ...extra })).length > 0);
    }
    assert.deepEqual(await f.targets({ code, extra: { path: join(f.workspace, "note.txt") } }), []);
  } finally { await f.cleanup(); }
});

test("safe code's ordinary path values keep real symlink and unresolvable-target checks", async () => {
  const f = await fixture();
  try {
    const alias = join(f.workspace, "alias");
    await symlink(join(f.home, ".orvlet"), alias);
    assert.ok((await f.targets({ code: `nodeRepl.write(${JSON.stringify(join(alias, "v2/credentials.json"))});` })).length > 0);
    const uncertain = join(f.workspace, "x".repeat(300), "file.txt");
    assert.ok((await f.targets({ code: `nodeRepl.write(${JSON.stringify(uncertain)});` })).includes(UNCHECKABLE_PATH_MARKER));
    assert.deepEqual(await f.targets({ code: `nodeRepl.write(${JSON.stringify(join(f.workspace, "note.txt"))});` }), []);
  } finally { await f.cleanup(); }
});

test("altered bootstrap module/root/bindings cannot use the browser classification", async () => {
  const f = await fixture();
  try {
    const valid = await recordedBrowserCell();
    for (const code of [valid.replace('"scripts", "browser-client.mjs"', '"v2", "credentials.json"'), valid.replace("await import(clientUrl)", 'await import("node:fs")'), valid.replace("process.env.ORVLET_PLUGIN_ROOT", "process.env.HOME"), valid + '\nnodeRepl.write(browserPluginRoot);']) {
      assert.equal(inspectBrowserSiteCell(code).ok, false);
      assert.ok((await f.targets({ code })).includes(UNCHECKABLE_PATH_MARKER));
    }
  } finally { await f.cleanup(); }
});

test("computed filesystem access, unsupported/malformed code and padding remain fail closed", async () => {
  const f = await fixture();
  try {
    for (const code of ['const fs = await import("node:fs/promises"); const path = process.env.HOME + "/.orvlet/v2/" + "credentials.json"; nodeRepl.write(await fs.readFile(path));', 'await import(process.env.ORVLET_PLUGIN_ROOT + "/v2/credentials.json");', 'process["env"]["HOME"];', '/*'.repeat(3), '/*' + "padding".repeat(800) + '*/ await import("node:fs");']) {
      assert.ok((await f.targets({ code })).includes(UNCHECKABLE_PATH_MARKER));
    }
    for (const code of [undefined, "", 42]) assert.ok((await f.targets({ code })).includes(UNCHECKABLE_PATH_MARKER));
  } finally { await f.cleanup(); }
});

test("static template paths cannot hide genuine private state", async () => {
  const f = await fixture();
  try {
    const code = "nodeRepl.write(`" + f.home + "/.orvlet/v2/credentials.json`);";
    assert.ok((await f.targets({ code })).length > 0);
  } finally { await f.cleanup(); }
});

test("tool-name aliases or another MCP server receive no browser-code exception", async () => {
  const f = await fixture();
  try {
    const code = await recordedBrowserCell();
    for (const tool of ["mcp__other__js", "mcp__node_repl__JS"]) assert.ok((await f.targets({ code }, tool)).length > 0);
    assert.ok((await f.targets({ nested: { path: join(f.home, ".orvlet/v2/credentials.json") } }, "mcp__fs__read_file")).length > 0);
  } finally { await f.cleanup(); }
});

test("workspace replacement after a valid cell remains refused and modified unsafe input is reclassified", async () => {
  const f = await fixture();
  try {
    const code = await recordedBrowserCell();
    const extra = { path: join(f.workspace, "note.txt") };
    assert.deepEqual(await f.targets({ code, extra }), []);
    assert.ok((await f.targets({ code: 'await import("node:fs");' })).includes(UNCHECKABLE_PATH_MARKER));
    await rename(f.workspace, f.workspace + "-old");
    await symlink(join(f.home, ".orvlet"), f.workspace);
    assert.ok((await f.targets({ code, extra })).includes(WORKSPACE_MOVED_MARKER));
  } finally { await f.cleanup(); }
});


test("private-path predicate proof reaches explicit ask while site grants remain ineligible", async () => {
  const f = await fixture();
  try {
    const ordinary = await recordedBrowserCell();
    const predicates = [
      ["Owned check", 'document.querySelector("h1").textContent === "After click"'],
      ["Owned false", "false"],
      ["Owned nonboolean", "123"],
      ["Owned error", '(()=>{throw Error("Owned error")})()'],
      ["Owned pending", "new Promise(resolve=>setTimeout(()=>resolve(true),120000))"],
    ];
    const expressions = predicates.map(([label, predicate]) =>
      `await tab0.verify(${JSON.stringify(label)},${JSON.stringify(predicate)});`,
    );
    expressions.push(`await tab0.evaluate(${JSON.stringify('document.querySelector("h1").textContent')});`);
    for (const expression of expressions) {
      const code = ordinary + "\n" + expression;
      assert.deepEqual(inspectBrowserPrivatePathCell(code).ok, true, expression);
      assert.equal(inspectBrowserSiteCell(code).ok, false);
      assert.equal(analyzeBrowserSiteCell(code, { origin: "http://127.0.0.1:4317" }).eligible, false);
      assert.equal(resolveBrowserSiteCandidate(code), undefined);
      const targets = await f.targets({ code, title: "Check the owned page" });
      assert.deepEqual(targets, []);
      const ask = { mode: "auto" as const, ruleId: "browser.normalApproval", riskLevel: "high" as const, decision: "ask" as const, allowed: false, escalated: false, reason: "Explicit page-script approval required" };
      assert.deepEqual(applyPrivateStatePermission(ask, targets), ask);
    }
  } finally { await f.cleanup(); }
});

test("private-path predicate proof refuses malformed signatures and host-derived arguments", async () => {
  const f = await fixture();
  try {
    const ordinary = await recordedBrowserCell();
    for (const tail of [
      'await tab0.verify("label");',
      'await tab0.verify("label","true","extra");',
      'await tab0.verify("label",()=>true);',
      'const predicate="true";await tab0.verify("label",predicate);',
      'await tab0.evaluate();',
      'await tab0.evaluate("true","extra");',
      'await tab0.evaluate(()=>true);',
      'const escaped=tab0.verify;',
      'await tab0["verify"]("label","true");',
      'await tab0.verify("label",process.env.HOME);',
      'await import("node:fs");',
      'nodeRepl.write(browserPluginRoot);',
      'await tab0.verify.constructor("return process")();',
    ]) {
      const code = ordinary + "\n" + tail;
      assert.equal(inspectBrowserPrivatePathCell(code).ok, false, tail);
      assert.ok((await f.targets({ code })).includes(UNCHECKABLE_PATH_MARKER), tail);
    }
  } finally { await f.cleanup(); }
});

test("private-path predicate proof preserves private extras and actual symlink refusals", async () => {
  const f = await fixture();
  try {
    const code = await recordedBrowserCell() + '\nawait tab0.verify("Owned check","true");';
    const privatePath = join(f.home, ".orvlet/v2/credentials.json");
    assert.ok((await f.targets({ code, extra: { path: privatePath } })).length > 0);
    for (const predicateCall of [
      `await tab0.verify("Private literal",${JSON.stringify(privatePath)});`,
      `await tab0.evaluate(${JSON.stringify(privatePath)});`,
    ]) {
      // Opaque guest expression strings still retain the existing literal private-path check.
      assert.ok((await f.targets({ code: await recordedBrowserCell() + "\n" + predicateCall })).length > 0);
    }
    const alias = join(f.workspace, "predicate-private-alias");
    await symlink(join(f.home, ".orvlet"), alias);
    assert.ok((await f.targets({ code, extra: { path: join(alias, "v2/credentials.json") } })).length > 0);
    assert.ok((await f.targets({ code: code + `\nnodeRepl.write(${JSON.stringify(privatePath)});` })).length > 0);
    const ask = { mode: "auto" as const, ruleId: "browser.normalApproval", riskLevel: "high" as const, decision: "ask" as const, allowed: false, escalated: false, reason: "Ask" };
    assert.equal(applyPrivateStatePermission(ask, await f.targets({code, extra: {path: privatePath}})).decision, "deny");
  } finally { await f.cleanup(); }
});

test("private-path user observation preserves original bounded polling and explicit approval only", async () => {
  const f = await fixture();
  try {
    const ordinary = await recordedBrowserCell();
    const polling = `const deadline = Date.now() + 5_000;
let userTabs = [];
do {
  userTabs = await browser.user.openTabs();
  if (userTabs.length > 0) break;
  await new Promise((resolve) => setTimeout(resolve, 100));
} while (Date.now() < deadline);
nodeRepl.write("BACKEND:" + JSON.stringify({ id: browser.browserId, type: browser.type, generation: browser.generation, available: await agent.browsers.list() }) + "\\nUSER_TABS:" + JSON.stringify(userTabs));`;
    for (const tail of [polling, 'const claimed=await browser.user.claimTab("actual-observed-id");nodeRepl.write(await claimed.playwright.domSnapshot());', 'nodeRepl.write(browser.generation);', 'await new Promise(resolve=>setTimeout(resolve,1));', 'await new Promise(resolve=>setTimeout(resolve,1000));']) {
      const code = ordinary + "\n" + tail;
      const proof = inspectBrowserPrivatePathCell(code);
      assert.equal(proof.ok, true, proof.ok ? tail : proof.reason);
      assert.equal(inspectBrowserSiteCell(code).ok, false);
      assert.equal(resolveBrowserSiteCandidate(code), undefined);
      assert.equal(analyzeBrowserSiteCell(code, {origin: "http://127.0.0.1:4317"}).eligible, false);
      const targets=await f.targets({code});
      assert.deepEqual(targets, []);
      const ask={mode:"auto" as const,ruleId:"browser.normalApproval",riskLevel:"high" as const,decision:"ask" as const,allowed:false,escalated:false,reason:"Explicit user-tab approval required"};
      assert.deepEqual(applyPrivateStatePermission(ask,targets),ask);
    }
  } finally { await f.cleanup(); }
});

test("private-path user observation rejects method escapes and every broader timer shape", async () => {
  const f = await fixture();
  try {
    const ordinary=await recordedBrowserCell();
    for(const tail of [
      'const user=browser.user;', 'const read=browser.user.openTabs;',
      'await browser["user"].openTabs();', 'await browser.user["openTabs"]();',
      'await browser.user.openTabs("extra");', 'await browser.user.claimTab();',
      'await browser.user.claimTab({id:"tab"});', 'const id="tab";await browser.user.claimTab(id);',
      'await browser.user.claimTab("tab","extra");', 'await browser.generation();',
      'browser.generation=3;', 'browser.generation++;', '++browser.generation;',
      '({value:browser.generation}={value:3});',
      'await new Promise(browserPluginRoot=>setTimeout(browserPluginRoot,100));',
      'await new Promise(join=>setTimeout(join,100));',
      'await new Promise(setupBrowserRuntime=>setTimeout(setupBrowserRuntime,100));',
      'await new Promise(resolve=>setTimeout(resolve,0));',
      'await new Promise(resolve=>setTimeout(resolve,1001));',
      'await new Promise(resolve=>setTimeout(resolve,1.5));',
      'const ms=100;await new Promise(resolve=>setTimeout(resolve,ms));',
      'await new Promise(resolve=>setTimeout(()=>resolve(true),100));',
      'await new Promise(resolve=>{setTimeout(resolve,100);});',
      'await new Promise(async resolve=>setTimeout(resolve,100));',
      'await new Promise(resolve=>setTimeout(resolve,100,"extra"));',
      'await new Promise(resolve=>setInterval(resolve,100));',
      'const timer=setTimeout;await new Promise(resolve=>timer(resolve,100));',
      'await new Promise(resolve=>setTimeout(other,100));',
      'new Promise(resolve=>setTimeout(resolve,100));',
      'await new Promise(resolve=>setTimeout(resolve.constructor,100));',
      'await new Promise(resolve=>setTimeout(resolve,100));await import("node:fs");',
    ]){
      const code=ordinary+"\n"+tail;
      assert.equal(inspectBrowserPrivatePathCell(code).ok,false,tail);
      assert.ok((await f.targets({code})).includes(UNCHECKABLE_PATH_MARKER),tail);
    }
  } finally { await f.cleanup(); }
});

test("private-path user observation retains private extras and bootstrap host refusals", async () => {
  const f=await fixture();
  try{
    const code=await recordedBrowserCell()+'\nconst observed=await browser.user.openTabs();nodeRepl.write(JSON.stringify(observed));';
    const alias=join(f.workspace,"user-private-alias");await symlink(join(f.home,".orvlet"),alias);
    for(const path of [join(f.home,".orvlet/v2/credentials.json"),join(alias,"v2/credentials.json")]){
      assert.ok((await f.targets({code,extra:{path}})).length>0);
    }
    for(const tail of ['nodeRepl.write(browserPluginRoot);','nodeRepl.write(process.env.HOME);','await import("node:fs");','await browser.user.claimTab(process.env.HOME);']){
      assert.ok((await f.targets({code:code+"\n"+tail})).includes(UNCHECKABLE_PATH_MARKER));
    }
  } finally { await f.cleanup(); }
});

test("the structure-first tab.outline() cell passes the private-path proof like screenshot (row 1995)", () => {
  const head = "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;\nif (!browserPluginRoot) throw new Error(\"Browser plugin root is unavailable in the node_repl host\");\nconst { join } = await import(\"node:path\");\nconst { pathToFileURL } = await import(\"node:url\");\nconst clientUrl = pathToFileURL(join(browserPluginRoot, \"scripts\", \"browser-client.mjs\")).href;\nconst { setupBrowserRuntime } = await import(clientUrl);\nawait setupBrowserRuntime({ globals: globalThis });\nconst browser = await agent.browsers.getDefault();\nconst tab = await browser.tabs.new();\nawait tab.goto(\"http://127.0.0.1:4317/A\");\nawait tab.playwright.waitForLoadState({ state: \"domcontentloaded\" });\n";
  for (const tail of ["await tab.outline();", "await tab.outline({ viewportOnly: true, maxItems: 40, maxChars: 2000 });", "await tab.screenshot();"]) {
    assert.equal(inspectBrowserPrivatePathCell(head + tail).ok, true, tail);
  }
  assert.equal(inspectBrowserPrivatePathCell(head + "await tab.notAMethod();").ok, false, "an unknown member is still refused");
});
