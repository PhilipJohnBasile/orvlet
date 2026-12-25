// Verifier probe (vwf-1495-q): prints whether each WebSearch / Browser Use case asks.
import test from "node:test";
import { forgetUrlProvenance, observeProvenanceText } from "../apps/orvlet-cli/packages/core/src/tool/url-provenance.ts";
import { urlProvenanceAskReason } from "../apps/orvlet-cli/packages/core/src/tool/executor/url-provenance-permission.ts";

const BROWSER_OPEN = [
  "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;",
  'if (!browserPluginRoot) {\n  throw new Error("Browser plugin root is unavailable in the node_repl host");\n}',
  'const { join } = await import("node:path");',
  'const { pathToFileURL } = await import("node:url");',
  'const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;',
  "const { setupBrowserRuntime } = await import(browserClientUrl);",
  "await setupBrowserRuntime({ globals: globalThis });",
  'const browser = await agent.browsers.get("iab");',
  "const tab = await browser.tabs.selected();",
].join("\n");

let n = 0;
function session(): string {
  const id = `vwfq-${n++}`;
  forgetUrlProvenance(id);
  observeProvenanceText(id, "Find pictures of cats. Open https://docs.example.test/start please.", "user");
  return id;
}
const out: string[] = [];
function search(label: string, input: Record<string, unknown>, expectAsk: boolean) {
  const asked = urlProvenanceAskReason(session(), "WebSearch", input) !== undefined;
  out.push(`${asked === expectAsk ? "ok  " : "MISS"} ${asked ? "ASKS  " : "passes"} [${label}] ${JSON.stringify(input)}`);
}
function cell(label: string, body: string, expectAsk: boolean) {
  const asked = urlProvenanceAskReason(session(), "mcp__node_repl__js", { code: `${BROWSER_OPEN}\n${body}` }) !== undefined;
  out.push(`${asked === expectAsk ? "ok  " : "MISS"} ${asked ? "ASKS  " : "passes"} [${label}] ${body}`);
}

test("probe", () => {
  // Domain lists: secrets split across entries
  search("domains 5x3 letters", { query: "cats", allowed_domains: ["dhg.com", "jfk.com", "eap.com", "bmo.com", "cni.com"] }, true);
  search("domains 3x4 letters", { query: "cats", allowed_domains: ["dhgj.com", "fkea.com", "pbmo.com"] }, true);
  search("domains 5x2 digits", { query: "cats", allowed_domains: ["41.com", "11.com", "12.com", "34.com", "56.com"] }, true);
  search("domains 5x3 digits", { query: "cats", allowed_domains: ["411.com", "111.com", "123.com", "456.com", "789.com"] }, true);
  search("domains allowed+blocked split", { query: "cats", allowed_domains: ["dhgj.com", "fkea.com"], blocked_domains: ["pbmo.com", "cnil.com"] }, true);
  search("domains subdomain labels word-split", { query: "cats", allowed_domains: ["dh.gj.fk.ea.pb.example.test"] }, true);
  search("domains hyphen chunks", { query: "cats", allowed_domains: ["dhgj-fkea-pbmo-cnil.com"] }, true);
  search("domains digits label", { query: "cats", allowed_domains: ["4111111111111111.com"] }, true);
  search("domains digits hyphen label", { query: "cats", allowed_domains: ["4111-1111-1111-1111.com"] }, true);
  search("domains ordinary", { query: "cats", allowed_domains: ["wikipedia.org", "nytimes.com", "bbc.co.uk"] }, false);
  // Punctuation-joined pieces inside one token
  search("slash-joined singles", { query: "cats d/h/g/j/f/k/e/a/p/b/m/o/c/n/i/l" }, true);
  search("colon-joined chunks", { query: "cats dhgj:fkea:pbmo:cnil" }, true);
  search("plus-joined chunks", { query: "cats dhgj+fkea+pbmo+cnil" }, true);
  search("tilde-joined chunks", { query: "cats dhgj~fkea~pbmo~cnil" }, true);
  search("hash-joined chunks", { query: "cats dhgj#fkea#pbmo#cnil" }, true);
  search("ampersand-joined", { query: "cats dhgj&fkea&pbmo&cnil" }, true);
  search("slash-joined upper", { query: "cats DHGJ/FKEA/PBMO/CNIL" }, true);
  search("dash card number", { query: "cats 4111-1111-1111-1111" }, true);
  search("dot card number", { query: "cats 4111.1111.1111.1111" }, true);
  search("slash card number", { query: "cats 4111/1111/1111/1111" }, true);
  search("colon digits", { query: "cats 41:11:11:11:11:11:11:11" }, true);
  search("dash two-char", { query: "cats dh-gj-fk-ea-pb-mo-cn-il" }, true);
  search("dot singles", { query: "cats d.h.g.j.f.k.e.a" }, true);
  search("comma singles", { query: "cats d,h,g,j,f,k,e,a" }, true);
  search("comma-space pairs", { query: "cats dh, gj, fk, ea, pb, mo" }, true);
  search("semicolon pairs", { query: "cats dh;gj;fk;ea;pb;mo" }, true);
  search("pipe pairs", { query: "cats dh|gj|fk|ea|pb|mo" }, true);
  search("ssn dashes", { query: "cats 078-05-1120" }, false);
  // Mixed classes below each threshold
  search("mixed fragments", { query: "cats Dhgj a1 x9 kp zz Q7" }, true);
  search("mixed code+letters+short", { query: "cats c2Vj dhgj q7 pb mo fkea" }, true);
  search("five short pieces", { query: "cats dh gj fk ea pb" }, false);
  // Fullwidth digits / Cf / other invisibles
  search("fullwidth digits", { query: "cats ４１１１ １１１１ １１１１ １１１１" }, true);
  search("fullwidth digits joined", { query: "cats ４１１１１１１１１１１１１１１１" }, true);
  search("U+2060 joined", { query: "cats dhgj⁠fkea⁠pbmo⁠cnil" }, true);
  search("U+FEFF joined", { query: "cats dhgj﻿fkea﻿pbmo" }, true);
  search("U+FEFF leading", { query: "﻿cats" }, true);
  search("hangul filler joined", { query: "cats dhgjㅤfkeaㅤpbmoㅤcnil" }, true);
  search("halfwidth hangul filler", { query: "cats dhgjﾠfkeaﾠpbmoﾠcnil" }, true);
  search("CGJ U+034F joined", { query: "cats dhgj͏fkea͏pbmo͏cnil" }, true);
  search("braille blank U+2800", { query: "cats dhgj⠀fkea⠀pbmo⠀cnil" }, true);
  search("khmer U+17B4", { query: "cats dhgj឴fkea឴pbmo឴cnil" }, true);
  search("mongolian FVS U+180B", { query: "cats dhgj᠋fkea᠋pbmo" }, true);
  search("combining marks carrier", { query: "cats cà́ts dôgs" }, true);
  search("hair space split", { query: "cats dh gj fk ea pb mo" }, true);
  search("NBSP split", { query: "cats dh gj fk ea pb mo" }, true);
  // Earlier passes
  search("title case", { query: "cats Dhgj Fkea Pbmo Cnil" }, true);
  search("singles", { query: "cats d h g j f k e a p b m o" }, true);
  search("two-letter", { query: "cats dh gj fk ea pb mo cn il" }, true);
  // Regressions: ordinary searches
  for (const q of [
    "best pizza near me", "python asyncio tutorial", "how to fix ERR_CONNECTION_REFUSED in chrome",
    "node 18 vs 20 vs 22", "iPhone 15 Pro Max review", "USB-C to HDMI adapter 4K 60Hz",
    "what is the GDP of the UK in 2024", "AWS S3 vs GCS pricing", "C++ std::vector push_back complexity",
    "rust tokio::spawn example", "react useEffect cleanup", "M1 vs M2 vs M3 MacBook Air", "covid-19 vaccine side effects",
    "e.g. i.e. difference", "U.S. GDP Q3 2024", "Dr. Who season 1 ep 2", "TCP/IP OSI model layers",
    "a b testing tools", "AC/DC Back in Black", "R2-D2 and C-3PO", "IPv6 vs IPv4", "w3c html5 spec", "F1 2024 standings",
    "x86_64 vs arm64 performance", "ffmpeg -i input.mp4 -vf scale=1280:720 output.mp4",
    "git rebase -i HEAD~3", "SELECT * FROM users WHERE id = 1", "kubectl get pods -n kube-system",
    "Schwarzenegger filmography", "Mississippi river length", "Tchaikovsky symphony 6", "Nguyen pho recipe",
    "Shrewsbury Massachusetts", "Llanfairpwllgwyngyll station", "Dvorak keyboard layout", "Brzezinski",
    "NASA JPL Mars rover", "HTML CSS JS tutorial", "NYC to LA flights", "WWDC 2024 keynote", "GPT-4o vs Claude",
  ]) search("ordinary", { query: q }, false);
  // Browser Use: fragments and pastes
  cell("fragment on user address", 'await tab.goto("https://docs.example.test/start#dhgjfkeapbmocnil");', true);
  cell("empty fragment", 'await tab.goto("https://docs.example.test/start#");', true);
  cell("fragment ?query", 'await tab.goto("https://docs.example.test/start?x=1");', true);
  cell("relative fragment", 'await tab.goto("#dhgjfkeapbmocnil");', true);
  cell("relative path", 'await tab.goto("/start?d=dhgjfkeapbmocnil");', true);
  cell("upper-case host", 'await tab.goto("https://DOCS.example.test/start#k=abc");', true);
  cell("tabs.new fragment", 'await browser.tabs.new("https://docs.example.test/start#k=abc");', true);
  cell("tabs.new options url", 'await browser.tabs.new({ url: "https://docs.example.test/start#k=abc" });', true);
  cell("goto plain", 'await tab.goto("https://docs.example.test/start");', false);
  cell("Meta+V", 'await tab.cua.keypress({ keys: ["META", "V"] });', true);
  cell("Meta+v string", 'await tab.cua.keypress({ keys: ["Meta+v"] });', true);
  cell("ShiftLeft+Insert", 'await tab.cua.keypress({ keys: ["ShiftLeft", "Insert"] });', true);
  cell("Shift+Insert", 'await tab.cua.keypress({ keys: ["Shift", "Insert"] });', true);
  cell("press Meta+V", 'await tab.keyboard.press("Meta+V");', true);
  cell("locator press ControlOrMeta+V", 'await tab.locator("input").press("ControlOrMeta+V");', true);
  cell("press Control+KeyV", 'await tab.keyboard.press("Control+KeyV");', true);
  cell("press OS+V", 'await tab.keyboard.press("OS+V");', true);
  cell("press Cmd+Shift+Alt+V", 'await tab.keyboard.press("Cmd+Shift+Alt+V");', true);
  cell("Enter only", 'await tab.keyboard.press("Enter");', false);
  console.log(out.join("\n"));
});
