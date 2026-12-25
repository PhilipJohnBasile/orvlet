import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { claudeSessionEnvironment, LiveLocalModelRoute, type LocalModelTarget, localWebSearchTool, planPageFetch, PrefixRestoreQueue,
  translateWebSearchResponse } from "../src/wave-a/websearch-bridge-and-live-switch.js";
import { clampSampling, localModelConflicts, orderParallelToolResults, ServingMemoryLedger, smallerModelSuggestions,
  translateReasoningFloor } from "../src/wave-a/concurrency-ledger-and-floor-translation.js";
import { auditMacOSFloor, BundleGroundingProfileCache, ComputerUseController, planInputRung, selectComputerUseModel } from "../src/wave-a/cua-shield-and-macos-floor.js";

const policy = { localModel: true, optedIn: true, airGapped: false, backend: "searxng" };
const use = { type: "tool_use", name: "web_search", id: "call_1", input: { query: "bears" } };
const declaration = { type: "web_search_20250305", name: "web_search" };
const seal = () => "test-host-ciphertext";
const translateWebSearchRequest = (p: unknown, block: unknown) => localWebSearchTool(policy, declaration).admit(p, block);

test("server search declaration, local invocation and correlated backend results", () => {
  assert.equal(localWebSearchTool(policy, declaration).tool.name, use.name);
  const request = translateWebSearchRequest(policy, use);
  assert.deepEqual(request.serverUse, { ...use, type: "server_tool_use" });
  assert.equal(request.backend, "searxng");
  assert.equal(request.name, "WebSearch");
  assert.deepEqual(translateWebSearchRequest(policy, request.serverUse), request);
  const output = { query: "bears", results: [{ url: "https://example.org", snippet: "Brown bears." }] };
  const { serverResult, modelResult } = translateWebSearchResponse(request, { tool_use_id: use.id, output }, seal);
  assert.deepEqual(serverResult, { type: "web_search_tool_result", tool_use_id: use.id, content: [
    { type: "web_search_result", title: "https://example.org", url: "https://example.org/", page_age: null, encrypted_content: seal() }] });
  assert.equal(JSON.parse(modelResult.content)[0].snippet, "Brown bears.");
  assert.throws(() => translateWebSearchResponse(request, { tool_use_id: "other", output }, seal));
  assert.throws(() => translateWebSearchResponse(request, { tool_use_id: use.id, output: { ...output, query: "other" } }, seal));
  assert.throws(() => translateWebSearchResponse(request, { tool_use_id: use.id,
    output: { ...output, results: [{ url: "file:///page" }] } }, seal));
  assert.throws(() => localWebSearchTool(policy, { ...declaration, unsupported: true }));
});

test("search budget, replay and domain restrictions cover both protocol projections", () => {
  const bridge = localWebSearchTool(policy, { ...declaration, max_uses: 2, allowed_domains: ["example.org"] });
  assert.throws(() => bridge.admit({ ...policy, backend: "brave" }, use));
  const request = bridge.admit(policy, use);
  assert.throws(() => bridge.admit(policy, use));
  bridge.admit(policy, { ...use, id: "second" });
  assert.throws(() => bridge.admit(policy, { ...use, id: "third" }));
  assert.deepEqual(request.input.allowed_domains, ["example.org"]);
  const result = { tool_use_id: use.id, output: { query: "bears", results: [{ url: "https://example.org" },
    { url: "https://elsewhere.org" }] } };
  assert.throws(() => translateWebSearchResponse(request, result, () => ""));
  const translated = translateWebSearchResponse(request, result, seal);
  assert.equal(translated.serverResult.content.length, 1);
  assert.equal(JSON.parse(translated.modelResult.content).length, 1);
});
for (const [key, value] of Object.entries({ optedIn: false, airGapped: true, localModel: false, backend: "unknown" })) {
  test("server search fails closed on " + key, () => {
    for (const override of [value, undefined, null]) {
      const invalid = { ...policy, [key]: override };
      assert.throws(() => localWebSearchTool(invalid, declaration));
      assert.throws(() => translateWebSearchRequest(invalid, use));
    }
  });
}
test("server search rejects malformed inputs and unsupported tools", () => {
  for (const patch of [{ type: "text" }, { name: "WebFetch" }, { id: "" }, { input: { query: "  " } },
    { input: { query: "ok", url: "https://example.org" } }]) assert.throws(() => translateWebSearchRequest(policy, { ...use, ...patch }));
});

const hostname = "search.example.org";
const page = "https://" + hostname + "/a";
const proxy = { hostname, proxyId: "user-tun", fakeAddresses: ["198.18.0.1"], enforcesPublicUpstream: true as const };
const resolution = (...addresses: string[]) => ({ hostname, addresses });
test("public page plans pin all and only validated direct addresses", () => {
  const direct = planPageFetch(page, resolution("1.1.1.1", "2606:4700:4700::1111", "::ffff:101:101"));
  assert.deepEqual(direct, { kind: "direct", url: page, pinnedAddresses: ["1.1.1.1", "2606:4700:4700::1111"] });
  assert.ok(Object.isFrozen(direct.pinnedAddresses));
  assert.equal(planPageFetch("https://[2606:4700::1]/", { hostname: "2606:4700::1", addresses: ["2606:4700::1"] }).kind, "direct");
  assert.throws(() => planPageFetch("https://1.1.1.1", { hostname: "1.1.1.1", addresses: ["8.8.8.8"] }));
});
for (const address of ["127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "169.254.169.254", "168.63.129.16",
  "0.0.0.0", "10.0.0.1", "100.127.255.255", "172.31.255.255", "192.168.1.1", "224.0.0.1", "::1", "fc00::1",
  "fe80::1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "200::1", "fe80::1%lo0", "invalid"]) {
  test("reject nonpublic or malformed resolver address " + address, () => {
    assert.throws(() => planPageFetch(page, resolution(address), proxy));
    assert.throws(() => planPageFetch(page, resolution("1.1.1.1", address), proxy));
  });
}
test("fake DNS permits only a matching trusted proxy and never returns a direct pin", () => {
  for (const address of ["198.18.0.0", "::ffff:c612:1", "198.19.255.255"]) {
    assert.deepEqual(planPageFetch(page, resolution(address), { ...proxy, fakeAddresses: [address] }),
      { kind: "proxy", proxyId: proxy.proxyId, url: page });
  }
  for (const mapping of [undefined, { ...proxy, hostname: "other.org" }, { ...proxy, fakeAddresses: ["198.18.0.2"] },
    { ...proxy, proxyId: "" }, { ...proxy, enforcesPublicUpstream: false as true }]) {
    assert.throws(() => planPageFetch(page, resolution("198.18.0.1"), mapping));
  }
  assert.throws(() => planPageFetch(page, resolution("1.1.1.1", "198.18.0.1"), proxy));
  assert.throws(() => planPageFetch(page, resolution(), proxy));
  assert.throws(() => planPageFetch(page, { ...resolution("1.1.1.1"), hostname: "old.example.org" }));
});
test("URL host, scheme, authority and literal addresses are validated before DNS exceptions", () => {
  for (const host of ["localhost.", "router.local", "x.localhost", "metadata.google.internal", "printer", "home.arpa",
    "198.18.0.1", "[::ffff:198.18.0.1]", "127.1", "0x7f000001", "user:pass@other.org"]) {
    const raw = "https://" + host + "/";
    const name = new URL(raw).hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
    assert.throws(() => planPageFetch(raw, { hostname: name, addresses: [name.includes(":") ? name : "198.18.0.1"] },
      { ...proxy, hostname: name }));
  }
  assert.throws(() => planPageFetch("file:///tmp/file", resolution("1.1.1.1")));
});

test("Codex route snapshots isolate overlapping turns and roll back rejected switches", () => {
  const a = { modelId: "a", endpoint: "http://localhost:8080/v1", headers: { Authorization: "first" } };
  const b = { modelId: "b", endpoint: "http://[::1]:9090/v1/", headers: { "X-Model": "second" } };
  const route = new LiveLocalModelRoute(a, [b]);
  const first = route.beginTurn(route.alias);
  a.headers.Authorization = "edited";
  assert.deepEqual(route.switchTo(b, 0), { alias: route.alias, modelId: "b", revision: 1 });
  const second = route.beginTurn(route.alias);
  b.headers["X-Model"] = "edited";
  assert.equal(first.headers.authorization, "first");
  assert.equal(first.endpoint, a.endpoint);
  assert.deepEqual({ ...second.headers }, { "x-model": "second" });
  assert.equal(second.endpoint, "http://[::1]:9090/v1");
  assert.ok(Object.isFrozen(second) && Object.isFrozen(second.headers));
  const invalidTargets: Partial<LocalModelTarget>[] = [{ modelId: "" }, { modelId: "unknown" }, { endpoint: "https://public.org" },
    { endpoint: "http://localhost:8080?key=invalid" }, { endpoint: "http://localhost:8181" }, { headers: { Host: "x" } },
    { headers: { x: "bad\nvalue" } }, { headers: { Test: "x", test: "y" } }];
  for (const patch of invalidTargets) {
    assert.throws(() => route.switchTo({ ...b, ...patch }, 1));
    assert.equal(route.beginTurn(route.alias), second);
  }
  assert.throws(() => route.switchTo(a, 0));
  assert.throws(() => route.beginTurn("another-alias"));
  assert.equal(route.switchTo(a, 1).revision, 2);
});

test("local Claude launch overrides inherited auto-mode and attribution values", () => {
  const env = Object.freeze({ USER_SETTING: "keep", CLAUDE_CODE_AUTO_MODE_SERVER: "1" });
  assert.deepEqual(claudeSessionEnvironment(env, true), { ...env, CLAUDE_CODE_AUTO_MODE_SERVER: "0", CLAUDE_CODE_ATTRIBUTION_HEADER: "0" });
  assert.deepEqual(claudeSessionEnvironment(env, false), env);
});
test("SpecPrefill queue reconstructs then binds on one stream, with stale and cancelled jobs isolated", () => {
  assert.throws(() => new PrefixRestoreQueue("default"));
  const queue = new PrefixRestoreQueue("target");
  const a = queue.enqueue("a"), b = queue.enqueue("b"), c = queue.enqueue("c");
  assert.throws(() => queue.enqueue("a"));
  assert.throws(() => queue.acquire("default"));
  assert.equal(queue.acquire("target"), a);
  assert.equal(queue.acquire("target"), undefined);
  assert.throws(() => queue.acknowledge(a, "default", "reconstruct"));
  assert.throws(() => queue.acknowledge(a, "target", "bind"));
  assert.throws(() => queue.acknowledge(b, "target", "reconstruct"));
  assert.equal(queue.cancelAfterDrain(c), true);
  queue.acknowledge(a, "target", "reconstruct");
  assert.throws(() => queue.acknowledge(a, "target", "reconstruct"));
  queue.acknowledge(a, "target", "bind");
  assert.equal(queue.acquire("target"), b);
  assert.equal(queue.cancelAfterDrain(a), false);
  assert.equal(queue.cancelAfterDrain(b), true);
  const again = queue.enqueue("a");
  assert.equal(queue.acquire("target"), again);
  assert.throws(() => queue.acknowledge(a, "target", "reconstruct"));
});

test("thinking floor survives SDK extra_body and template precedence without input mutation", () => {
  const kwargs = Object.freeze({ enable_thinking: false, reasoning_effort: "high", unrelated: 7 });
  const payload = { model: "qwen", chat_template_kwargs: kwargs, extra_body: { chat_template_kwargs: { enable_thinking: true } } };
  assert.deepEqual(translateReasoningFloor(payload), { model: "qwen", reasoning_effort: "none",
    chat_template_kwargs: { ...kwargs, reasoning_effort: "none" }, extra_body: { reasoning_effort: "none",
      chat_template_kwargs: { enable_thinking: false, reasoning_effort: "none" } } });
  assert.equal(translateReasoningFloor({ enable_thinking: false }).reasoning_effort, "none");
  assert.equal(translateReasoningFloor({}, true).reasoning_effort, "none");
  assert.deepEqual(translateReasoningFloor({ enable_thinking: true }), { enable_thinking: true });
  assert.throws(() => translateReasoningFloor({ extra_body: [] }));
});
test("OOM suggestions use actual free headroom and deterministic ties", () => {
  const big = { id: "big", bytes: 80 };
  const items = [{ id: "b", bytes: 60 }, { id: "a", bytes: 60 }, { id: "c", bytes: 40 }, big];
  assert.deepEqual(smallerModelSuggestions(big, 60, items).map(m => m.id), ["a", "b", "c"]);
  assert.deepEqual(smallerModelSuggestions(big, 80, items), []);
  assert.deepEqual(smallerModelSuggestions(big, 39, items), []);
  assert.throws(() => smallerModelSuggestions(big, NaN, items));
  assert.throws(() => smallerModelSuggestions(big, 10, [...items, big]));
});
const turn = (id: string, engine = "main", model = "a", weights = 50, working = 10) => ({ id, engine, model, weights, working });
test("same resident model shares weights across chats and releases each working set exactly once", () => {
  assert.equal(localModelConflicts(undefined, "a"), false);
  assert.equal(localModelConflicts("a", "a"), false);
  assert.equal(localModelConflicts("a", "b"), true);
  const ledger = new ServingMemoryLedger(100);
  ledger.enqueue(turn("1")); ledger.enqueue(turn("2"));
  const a = ledger.admitNext()!.lease, b = ledger.admitNext()!.lease;
  assert.equal(a.generation, b.generation);
  assert.equal(ledger.usedBytes, 70);
  assert.throws(() => ledger.enqueue(turn("1")));
  assert.throws(() => ledger.enqueue(turn("wrong", "main", "a", 51)));
  assert.equal(ledger.finish({ ...a }), false);
  ledger.enqueue(turn("3", "main", "b"));
  assert.equal(ledger.admitNext(), undefined);
  assert.equal(ledger.finish(a), true);
  assert.equal(ledger.finish(a), false);
  assert.equal(ledger.admitNext(), undefined);
  ledger.finish(b);
  const next = ledger.admitNext()!;
  assert.deepEqual(next.evicted, [{ engine: "main", generation: a.generation }]);
  assert.notEqual(next.lease.generation, a.generation);
  assert.equal(ledger.usedBytes, 60);
});
test("bounded bypass drains a conflicting resident despite a continuous stream of smaller turns", () => {
  const ledger = new ServingMemoryLedger(100, 2);
  ledger.enqueue(turn("active")); const active = ledger.admitNext()!.lease;
  ledger.enqueue(turn("oldest", "main", "b"));
  const tickets = [0, 1, 2].map(i => ledger.enqueue(turn("small" + i)));
  for (let i = 0; i < 2; i++) {
    const bypass = ledger.admitNext()!.lease;
    assert.equal(bypass.id, "small" + i); ledger.finish(bypass);
  }
  assert.equal(ledger.admitNext(), undefined);
  ledger.finish(active);
  assert.equal(ledger.admitNext()!.lease.id, "oldest");
  assert.equal(ledger.cancelQueued(tickets[2]!), true);
  const fresh = ledger.enqueue(turn("small2"));
  assert.equal(ledger.cancelQueued(tickets[2]!), false); assert.equal(ledger.cancelQueued(fresh), true);
});
test("multiple victim evictions reconcile weights and caches before a full-capacity admission", () => {
  const ledger = new ServingMemoryLedger(100);
  const victims = ["first", "second", "third"].map(engine => {
    ledger.enqueue(turn(engine, engine, "model", 20, 1));
    const { lease } = ledger.admitNext()!;
    ledger.resizeOffload(engine, lease.generation, 10); ledger.finish(lease);
    return { engine, generation: lease.generation };
  });
  assert.equal(ledger.usedBytes, 90);
  ledger.enqueue(turn("large", "other", "large", 95, 5));
  const grant = ledger.admitNext()!;
  assert.deepEqual(grant.evicted, victims); assert.deepEqual(grant.shrunk, []);
  assert.equal(ledger.usedBytes, 100);
  ledger.finish(grant.lease); ledger.releaseIdle("other", grant.lease.generation);
  assert.equal(ledger.usedBytes, 0);
});
test("per-engine caches share headroom and idle offload shrinks before weight eviction", () => {
  const ledger = new ServingMemoryLedger(120);
  ledger.enqueue(turn("1", "e1", "a", 30)); ledger.enqueue(turn("2", "e2", "b", 30));
  const a = ledger.admitNext()!.lease, b = ledger.admitNext()!.lease;
  ledger.resizeOffload("e1", a.generation, 30);
  assert.throws(() => ledger.resizeOffload("e2", a.generation, 1));
  assert.throws(() => ledger.resizeOffload("e2", b.generation, 11));
  ledger.resizeOffload("e2", b.generation, 10);
  assert.equal(ledger.usedBytes, 120);
  ledger.enqueue(turn("3", "e3", "c", 20, 5));
  assert.equal(ledger.admitNext(), undefined);
  ledger.finish(a);
  const grant = ledger.admitNext()!;
  assert.deepEqual(grant.shrunk, [{ engine: "e1", generation: a.generation, bytes: 15 }]);
  assert.deepEqual(grant.evicted, []); assert.equal(ledger.usedBytes, 120);
});
test("media reload ownership expires on idle release and cannot cross media kinds or generations", () => {
  const ledger = new ServingMemoryLedger(100);
  for (const media of ["image", "video"] as const) ledger.enqueue({ ...turn(media), media });
  const image = ledger.admitNext()!.lease, video = ledger.admitNext()!.lease;
  assert.equal(ledger.canDispatch(image), false);
  ledger.markMediaReady(image);
  assert.equal(ledger.canDispatch(image), true); assert.equal(ledger.canDispatch(video), false);
  assert.equal(ledger.releaseIdle(image.engine, image.generation), false);
  ledger.finish(image); ledger.finish(video);
  assert.equal(ledger.releaseIdle(image.engine, image.generation), true);
  ledger.enqueue({ ...turn("image"), media: "image" });
  const reload = ledger.admitNext()!.lease;
  assert.equal(ledger.canDispatch(reload), false);
  assert.throws(() => ledger.markMediaReady(image)); assert.equal(ledger.finish(image), false);
});
for (const invalid of [-1, 0.4, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) test("invalid ledger quantity " + invalid, () => {
  const ledger = new ServingMemoryLedger(100);
  assert.throws(() => ledger.enqueue(turn("bad", "e", "a", invalid)));
  assert.throws(() => ledger.enqueue(turn("huge", "e", "a", 95, 6)));
  assert.equal(ledger.usedBytes, 0); assert.equal(ledger.admitNext(), undefined);
});
test("Qwen results follow original parallel call IDs and sampling honors zero and top_k above 64", () => {
  const a = { tool_call_id: "a", content: 1 }, b = { tool_call_id: "b", content: 2 };
  assert.deepEqual(orderParallelToolResults(["b", "a"], [a, b]), [b, a]);
  for (const results of [[a], [a, a], [a, { ...b, tool_call_id: "c" }]]) assert.throws(() => orderParallelToolResults(["a", "b"], results));
  assert.throws(() => orderParallelToolResults(["a", "a"], [a, a]));
  assert.deepEqual(clampSampling({ top_k: 777, top_p: 4, temperature: -1 }, 256), { top_k: 256, top_p: 1, temperature: 0 });
  for (const k of [0, 1, 65, 100]) assert.equal(clampSampling({ top_k: k }, 512).top_k, k);
  assert.deepEqual(clampSampling({}, 1), {}); assert.throws(() => clampSampling({ temperature: NaN }, 1));
});

const target = { agent: "seat", windowId: "w1", settled: true, captureExcluded: true,
  frontmostFallback: false, confirmed: false, lockApp: true };
const input = { accessibility: true, keyboard: true, pointerHitsTarget: true, needsApproval: false };
test("shield waits for target capture exclusion and confirmed fallback, scopes the lock and prefers AX", () => {
  const ctl = new ComputerUseController(10);
  for (const patch of [{ settled: false }, { captureExcluded: false }, { frontmostFallback: true }, { windowId: "" }]) {
    assert.throws(() => ctl.start({ ...target, ...patch }, 0)); assert.equal(ctl.state.lease, undefined);
  }
  const lease = ctl.start({ ...target, frontmostFallback: true, confirmed: true }, 0);
  assert.equal(lease.locked, true); assert.throws(() => ctl.start(target, 1));
  assert.equal(planInputRung(input), "accessibility");
  assert.equal(planInputRung({ ...input, accessibility: false }), "keyboard_shortcut");
  assert.equal(planInputRung({ ...input, accessibility: false, keyboard: false }), "synthetic_pointer");
  assert.throws(() => planInputRung({ accessibility: false, keyboard: false, pointerHitsTarget: false }));
});
for (const kind of ["approve", "working"] as const) test("global Esc always clears " + kind + " and rejects late callbacks", () => {
  const ctl = new ComputerUseController(10), lease = ctl.start(target, 0);
  const action = ctl.prepare(lease, { ...input, key: "Q", modifiers: ["shift", "command"] }, 1);
  assert.throws(() => ctl.dispatch(lease, action, 1));
  if (kind === "working") { ctl.approve(lease, action, 1); ctl.dispatch(lease, action, 2); }
  ctl.stop(); ctl.stop();
  const replacement = ctl.start({ ...target, lockApp: false }, 3);
  ctl.targetLost(lease);
  assert.equal(ctl.state.lease, replacement); assert.equal(ctl.state.action, undefined);
  assert.throws(() => ctl.approve(lease, action, 4)); assert.throws(() => ctl.verified(lease, action, true, 4));
  ctl.targetLost(replacement); assert.equal(ctl.state.lease, undefined);
});
test("per-action confirmation, watchdog, verified completion and failed verification", () => {
  const ctl = new ComputerUseController(10), lease = ctl.start(target, 0);
  for (const change of [{ key: "Return", modifiers: ["cmd"] }, { key: "Delete", modifiers: ["command", "shift"] },
    { key: "Esc", modifiers: ["option", "cmd"] }, { key: "⌘⇧Q" }, { key: "opt+meta+esc" },
    { menu: "Force Quit Finder" }, { menu: "Restart…" }]) {
    const a = ctl.prepare(lease, { ...input, ...change }, 1);
    assert.ok(a.approvalRequired); assert.throws(() => ctl.approve(lease, { ...a }, 1)); ctl.approve(lease, a, 1);
    ctl.dispatch(lease, a, 1); assert.throws(() => ctl.prepare(lease, input, 1)); ctl.verified(lease, a, true, 1);
  }
  ctl.heartbeat(lease, 8); assert.equal(ctl.watchdog(17), false);
  const action = ctl.prepare(lease, input, 17); ctl.dispatch(lease, action, 17);
  assert.throws(() => ctl.verified(lease, action, true, 18)); assert.equal(ctl.state.lease, undefined);
  const next = ctl.start(target, 20); const a = ctl.prepare(next, input, 20);
  ctl.dispatch(next, a, 20); ctl.verified(next, a, false, 21); assert.equal(ctl.state.lease, undefined);
});
test("CUA model precedence fails closed when a selected model is unavailable", () => {
  const available = new Set(["agent", "global", "chat"]);
  assert.equal(selectComputerUseModel("agent", "global", "chat", available), "agent");
  assert.equal(selectComputerUseModel(undefined, "global", "chat", available), "global");
  assert.equal(selectComputerUseModel(undefined, undefined, "chat", available), "chat");
  assert.throws(() => selectComputerUseModel("missing", "global", "chat", available));
});

const manifest = { path: "Package.swift", text: "let p = Package(platforms: [.iOS(.v16), .macOS(.v15)])" };
test("Swift availability scopes, else branches, guard continuations, comments and string literals", () => {
  const lines = ["/* nested /* mark */ ModernAPI */", "let s = #\"ModernAPI {\"#", "ModernAPI()",
    "if #available(macOS 27.0, *) { if ready { ModernAPI() } } else { ModernAPI() }",
    "@available(macOS 27, *) func newOnly() { ModernAPI() }", "func run() {",
    " guard #available(macOS 27, *) else { ModernAPI(); return }", " ModernAPI()", "}", "ModernAPI()",
    "if #available(macOS 26, *) { ModernAPI() }"];
  const files = [{ path: "B.swift", text: lines.join("\n") }, { path: "A.swift", text: "ModernAPI()" }];
  const report = auditMacOSFloor(manifest, files, ["ModernAPI"]);
  assert.deepEqual(report, auditMacOSFloor(manifest, [...files].reverse(), ["ModernAPI"]));
  assert.equal(report.floor, "15"); assert.deepEqual(report.review, []);
  assert.deepEqual(report.unguarded.map(f => [f.path, f.line]), [["A.swift", 1], ...[3, 4, 7, 10, 11].map(n => ["B.swift", n])]);
  assert.deepEqual(report.targets.map(t => t.status), ["blocked", "blocked", "clear-for-scanned-inputs"]);
});
test("unknown manifest expressions and unclosed string interpolation require review", () => {
  for (const text of ["// platforms: [.macOS(.v15)]", "let p = Package(platforms: configured)",
    "Other(platforms: [.macOS(.v15)]); Package()", "let p = Package(platforms: [.macOS(minimum)])",
    "let p = Package(platforms: [.macOS(v15)])"]) {
    assert.equal(auditMacOSFloor({ ...manifest, text }, []).targets[0]?.status, "review");
  }
  const report = auditMacOSFloor(manifest, [{ path: "A.swift", text: 'print("\\(format("ok")' }]);
  assert.equal(report.review[0]?.line, 1); assert.equal(report.targets[0]?.status, "review");
  assert.equal(auditMacOSFloor({ ...manifest, text: 'Package(platforms: [.macOS("26.1")])' }, []).targets[1]?.belowFloor, true);
});
test("the displayed platform clause comes from the parsed manifest declaration", () => {
  const text = '// Old deployment: .macOS("27.0")\n' + manifest.text;
  const report = auditMacOSFloor({ ...manifest, text }, []);
  assert.equal(report.floor, "15");
  assert.equal(report.floorClause, ".macOS(.v15)");
});
test("Swift literal text stays hidden while nested and multiline interpolation is audited at its exact line", () => {
  const lines = [
    '// ModernAPI() "quoted comment"',
    'let text = """',
    "Literal ModernAPI { }",
    '"""',
    'let pattern = #/ModernAPI [{}"]/#',
    String.raw`let rawText = #"\(ModernAPI()) \#(format("ModernAPI"))"#`,
    String.raw`let nested = "\(format("ModernAPI") + "\(current.variant.displayName)")"`,
    'let multiline = #"""',
    String.raw`stage \#(render(`,
    "  ModernAPI()",
    "))",
    '"""#',
    "ModernAPI()",
  ];
  const report = auditMacOSFloor(manifest, [{ path: "A.swift", text: lines.join("\n") }], ["ModernAPI", "variant.displayName"]);
  assert.deepEqual(report.review, []);
  assert.deepEqual(report.unguarded.map(f => [f.line, f.symbol]), [[7, "variant.displayName"], [10, "ModernAPI"], [13, "ModernAPI"]]);
});
test("the macOS 26 catalog uses token scopes for interpolation, including same-line guards", () => {
  const files = [{ path: "A.swift", text: [
    String.raw`if #available(macOS 26, *) { print("\(SpeechAnalyzer())") } else { print("\(SpeechAnalyzer())") }`,
    String.raw`func ready() { guard #available(macOS 26, *) else { return }; print("\(SpeechAnalyzer())") }`,
    String.raw`let literal = "SpeechAnalyzer()"`,
  ].join("\n") }];
  const report = auditMacOSFloor(manifest, files, ["SpeechAnalyzer"], 26);
  assert.deepEqual(report.review, []);
  assert.deepEqual(report.unguarded.map(f => f.line), [1]);
  assert.deepEqual(report.guarded.map(f => f.line), [1, 2]);
  assert.deepEqual(report.targets.map(t => t.status), ["blocked", "clear-for-scanned-inputs", "clear-for-scanned-inputs"]);
});
test("cross-file availability declarations and conditional compilation preserve the outer platform floor", () => {
  const sources = [{ path: "Type.swift", text: "@available(macOS 27, *) public struct NewType {}" },
    { path: "Use.swift", text: ["func run() {", "#if FEATURE", "guard #available(macOS 27, *) else { return }",
      "NewType()", "#else", "NewType()", "#endif", "NewType()", "}"].join("\n") }];
  const audit = auditMacOSFloor(manifest, sources);
  assert.deepEqual(audit.unguarded.map(f => [f.path, f.line, f.symbol]), [["Use.swift", 6, "NewType"], ["Use.swift", 8, "NewType"]]);
});
test("canImport guards only the matching import and @available guards declaration headers", () => {
  const guardedSource = [
    "#if canImport(FoundationModels)",
    "import FoundationModels",
    "@available(macOS 27.0, *)",
    "public struct Adapter: LanguageModelExecutor {",
    "  public func respond(to req: LanguageModelExecutorGenerationRequest) {}",
    "}",
    "#endif",
  ].join("\n");
  const report26 = auditMacOSFloor(manifest, [{ path: "A.swift", text: guardedSource }], ["FoundationModels", "LanguageModelSession"], 26);
  const report27 = auditMacOSFloor(manifest, [{ path: "A.swift", text: guardedSource }], ["LanguageModelExecutor", "LanguageModelExecutorGenerationRequest"], 27);
  assert.deepEqual(report26.unguarded, []);
  assert.deepEqual(report26.guarded.map(f => [f.line, f.symbol]), [[2, "FoundationModels"]]);
  assert.deepEqual(report27.unguarded, []);
  assert.deepEqual(report27.guarded.map(f => [f.line, f.symbol]), [[4, "LanguageModelExecutor"], [5, "LanguageModelExecutorGenerationRequest"]]);

  const leakySource = [
    "#if canImport(FoundationModels)",
    "import FoundationModels",
    "let session = LanguageModelSession()",
    "#else",
    "import FoundationModels",
    "#endif",
  ].join("\n");
  const leaky = auditMacOSFloor(manifest, [{ path: "B.swift", text: leakySource }], ["FoundationModels", "LanguageModelSession"], 26);
  assert.deepEqual(leaky.unguarded.map(f => [f.line, f.symbol]), [[3, "LanguageModelSession"], [5, "FoundationModels"]]);
});
test("real OrvletEngine Package.swift targets macOS 15 while synthetic macOS 27.0 excludes 15 and 26", async () => {
  const path = "packages/desktop/native/orvlet-engine/Package.swift";
  const text = await readFile(new URL("../../desktop/native/orvlet-engine/Package.swift", import.meta.url), "utf8");
  const report = auditMacOSFloor({ path, text }, []);
  assert.equal(report.floor, "15"); assert.deepEqual(report.unguarded, []); assert.deepEqual(report.review, []);
  assert.deepEqual(report.targets.map(t => [t.target, t.status]), [[15, "clear-for-scanned-inputs"], [26, "clear-for-scanned-inputs"], [27, "clear-for-scanned-inputs"]]);

  const synthetic27 = auditMacOSFloor({ path: "Package.swift", text: 'let package = Package(platforms: [.macOS("27.0")])' }, []);
  assert.equal(synthetic27.floor, "27.0");
  assert.deepEqual(synthetic27.targets.map(t => [t.target, t.status]), [[15, "blocked"], [26, "blocked"], [27, "clear-for-scanned-inputs"]]);
});

test("BundleGroundingProfileCache hits only on exact bundle and version within TTL", () => {
  const cache = new BundleGroundingProfileCache(1000);
  const profile = cache.record("com.example.app", "1.0", { accessibility: true, keyboard: false, pointerHitsTarget: false }, 100);
  assert.deepEqual(profile, { bundleId: "com.example.app", bundleVersion: "1.0", rung: "accessibility", verifiedAt: 100 });
  assert.equal(cache.lookup("com.example.app", "1.0", 1099), profile);
  assert.equal(cache.lookup("com.example.app", "2.0", 1099), undefined, "version change fails closed");
  assert.equal(cache.lookup("com.example.other", "1.0", 1099), undefined, "unknown bundle fails closed");
  assert.equal(cache.lookup("com.example.app", "1.0", 1100), undefined, "TTL boundary expires");
  assert.equal(cache.size, 0, "expired entry is evicted on lookup");
});

test("BundleGroundingProfileCache rejects unverified input, bad timestamps, and bad config", () => {
  const cache = new BundleGroundingProfileCache(1000);
  assert.throws(() => cache.record("com.example.app", "1.0", { accessibility: false, keyboard: false, pointerHitsTarget: false }, 10));
  assert.equal(cache.size, 0, "failed record stores nothing");
  assert.throws(() => cache.record("com.example.app", "1.0", { accessibility: true, keyboard: false, pointerHitsTarget: false }, 5), "non-monotonic timestamp");
  assert.throws(() => cache.record("", "1.0", { accessibility: true, keyboard: false, pointerHitsTarget: false }, 10));
  assert.throws(() => cache.record("com.example.app", " ", { accessibility: true, keyboard: false, pointerHitsTarget: false }, 10));
  assert.throws(() => new BundleGroundingProfileCache(0));
  assert.throws(() => new BundleGroundingProfileCache(1000, 0));
});

test("BundleGroundingProfileCache evicts oldest on overflow and supports invalidate and clear", () => {
  const cache = new BundleGroundingProfileCache(10000, 2);
  cache.record("a", "1", { accessibility: true, keyboard: false, pointerHitsTarget: false }, 1);
  cache.record("b", "1", { accessibility: false, keyboard: true, pointerHitsTarget: false }, 2);
  cache.record("c", "1", { accessibility: false, keyboard: false, pointerHitsTarget: true }, 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.lookup("a", "1", 4), undefined, "oldest evicted");
  assert.equal(cache.lookup("b", "1", 4)?.rung, "keyboard_shortcut");
  assert.equal(cache.lookup("c", "1", 4)?.rung, "synthetic_pointer");
  cache.invalidate("b");
  assert.equal(cache.lookup("b", "1", 5), undefined);
  assert.equal(cache.lookup("c", "1", 5)?.rung, "synthetic_pointer");
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.lookup("c", "1", 6), undefined);
});
