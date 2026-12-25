// specs/external-agents.md, "Provider icons": every provider Orvlet lists draws a bundled brand
// mark, and an agent without one keeps a generic icon instead of borrowing another brand's mark.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentProviderIcon.test.ts
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILT_IN_EXTERNAL_AGENTS } from "@orvlet/shared/external-agents";
import { AgentProviderIcon } from "../src/components/ui/AgentProviderIcon.js";
import {
  AGENT_PROVIDER_MARKS,
  resolveAgentProviderMark,
} from "../src/components/ui/agentProviderMarks.js";

const sourcesUrl = new URL("../src/assets/provider-icons/agent-provider-icon-sources.json", import.meta.url);
const providerIconsDir = new URL("../src/assets/provider-icons/", import.meta.url);

interface SourceRecord {
  schemaVersion: number;
  reviewedAt: string;
  source: { name: string; commit: string; license: string; copyright: string };
  marks: { brand: string; agentIds: string[]; asset?: string; sourceFile: string; sourceSymbol: string }[];
}

const record = JSON.parse(readFileSync(sourcesUrl, "utf8")) as SourceRecord;
const markIds = Object.keys(AGENT_PROVIDER_MARKS);

test("every built-in external agent has a bundled mark or is a documented fallback", () => {
  const fallbacks = new Set(["gemini", "goose"]);
  for (const agent of BUILT_IN_EXTERNAL_AGENTS) {
    const resolved = resolveAgentProviderMark(agent.id);
    if (fallbacks.has(agent.id)) {
      assert.equal(resolved.kind, "fallback", `${agent.id} must stay a generic mark`);
    } else {
      assert.notEqual(resolved.kind, "fallback", `${agent.id} needs a bundled mark or a fallback entry`);
    }
  }
});

test("ids from the terminal, launcher and registry catalogs reach their brand", () => {
  assert.equal(resolveAgentProviderMark("claude-code").kind, "paths");
  assert.equal(resolveAgentProviderMark("codex").kind, "paths");
  assert.equal(resolveAgentProviderMark("opencode").kind, "paths");
  assert.equal(resolveAgentProviderMark("cursor").kind, "paths");
  assert.equal(resolveAgentProviderMark("grok").kind, "paths");
  assert.equal(resolveAgentProviderMark("kiro").kind, "paths");
  assert.equal(resolveAgentProviderMark("fx").kind, "paths");
  assert.equal(resolveAgentProviderMark("muse").kind, "paths");
  assert.equal(resolveAgentProviderMark("pi").kind, "paths");
  assert.deepEqual(resolveAgentProviderMark("antigravity"), { kind: "monogram", name: "Antigravity" });
  assert.deepEqual(resolveAgentProviderMark("orvlet"), { kind: "orvlet" });
  assert.deepEqual(resolveAgentProviderMark("orvlet-acp"), { kind: "orvlet" });
});

test("aliases resolve to the same mark as their canonical id", () => {
  const aliases: Record<string, string> = {
    claude: "claude-code",
    "claude-agent": "claude-code",
    "claude-acp": "claude-code",
    "codex-acp": "codex",
    "cursor-agent": "cursor",
    "grok-build": "grok",
    "muse-code": "muse",
    "opencode-v2": "opencode",
    "pi-acp": "pi",
  };
  for (const [alias, canonical] of Object.entries(aliases)) {
    assert.deepEqual(resolveAgentProviderMark(alias), resolveAgentProviderMark(canonical), alias);
  }
  assert.deepEqual(
    resolveAgentProviderMark("  Claude-Code  "),
    resolveAgentProviderMark("claude-code"),
    "ids are matched after trimming and lowercasing",
  );
});

test("an unknown or custom agent keeps the generic icon", () => {
  for (const id of [null, undefined, "", "   ", "custom-agent", "gemini", "goose", "qwen"]) {
    assert.deepEqual(resolveAgentProviderMark(id), { kind: "fallback" }, String(id));
  }
});

test("each mark is drawable: viewBox, fills, paths and fill rules are valid", () => {
  for (const [id, mark] of Object.entries(AGENT_PROVIDER_MARKS)) {
    assert.ok(mark.brand.trim(), id);
    assert.match(mark.viewBox, /^-?\d+(\.\d+)?( -?\d+(\.\d+)?){3}$/u, `${id} viewBox`);
    for (const color of [mark.fill.light, mark.fill.dark]) {
      assert.match(color, /^#[0-9a-f]{3,8}$/iu, `${id} fill ${color}`);
    }
    assert.ok(mark.paths.length > 0, id);
    for (const path of mark.paths) {
      assert.match(path.d, /^[Mm]/u, `${id} path must start with a move command`);
      assert.ok(!path.d.includes("http"), `${id} path must not reference a network asset`);
      if (path.fill) {
        assert.match(path.fill.light, /^#[0-9a-f]{3,8}$/iu, `${id} path fill`);
        assert.match(path.fill.dark, /^#[0-9a-f]{3,8}$/iu, `${id} path fill`);
      }
      if (path.fillRule) assert.ok(["evenodd", "nonzero"].includes(path.fillRule), id);
      if (path.gradient) {
        assert.ok(path.gradient.stops.length >= 2, `${id} gradient needs two stops`);
        for (const stop of path.gradient.stops) {
          assert.ok(stop.offset >= 0 && stop.offset <= 1, `${id} gradient offset`);
          assert.match(stop.color, /^#[0-9a-f]{3,8}$/iu, `${id} gradient stop`);
        }
      }
    }
  }
});

test("no two brands reuse the same geometry", () => {
  const signatures = new Map<string, string>();
  for (const [id, mark] of Object.entries(AGENT_PROVIDER_MARKS)) {
    const signature = `${mark.viewBox}|${mark.paths.map((path) => path.d).join(";")}`;
    const previous = signatures.get(signature);
    assert.equal(previous, undefined, `${id} duplicates ${previous}`);
    signatures.set(signature, id);
  }
});

test("Muse keeps its two gradients and Kiro keeps its evenodd hole", () => {
  const muse = AGENT_PROVIDER_MARKS.muse!;
  const gradients = muse.paths.filter((path) => path.gradient);
  assert.equal(gradients.length, 2);
  assert.deepEqual(
    gradients[0]!.gradient!.stops.map((stop) => stop.offset),
    [0, 0.4, 0.83, 1],
  );
  const kiro = AGENT_PROVIDER_MARKS.kiro!;
  assert.equal(kiro.paths[0]!.fillRule, "evenodd");
  assert.equal(kiro.paths.length, 4);
});

test("the source record covers every mark and pins T3's license", () => {
  assert.equal(record.source.name, "T3 Code");
  assert.equal(record.source.license, "MIT");
  assert.match(record.source.copyright, /T3 Tools Inc\./u);
  assert.match(record.source.commit, /^[0-9a-f]{40}$/u);
  const recorded = new Set(record.marks.flatMap((mark) => mark.agentIds));
  for (const id of [...markIds, "orvlet", "orvlet-acp"]) {
    assert.ok(recorded.has(id), `source record is missing ${id}`);
  }
  assert.ok(!recorded.has("antigravity"), "Antigravity has no recorded artwork and must not claim a mark");
  for (const id of recorded) {
    assert.notEqual(resolveAgentProviderMark(id).kind, "fallback", `recorded id ${id} has no mark`);
  }
  for (const mark of record.marks) {
    assert.ok(mark.sourceFile.trim(), mark.brand);
    assert.ok(mark.sourceSymbol.trim(), mark.brand);
  }
});

test("no untraced brand image ships: the provider-icons folder holds only the source record", () => {
  // specs/provider-neutral-models.md, "Brand marks and monograms": every brand image needs a
  // recorded source, license and pinned revision. The untraced logo files were removed.
  assert.deepEqual(readdirSync(providerIconsDir).sort(), ["agent-provider-icon-sources.json"]);
  assert.ok(!existsSync(new URL("agent-antigravity.png", providerIconsDir)));
  const module = readFileSync(new URL("../src/components/ui/agentProviderMarks.ts", import.meta.url), "utf8");
  assert.ok(!module.includes("data:image"), "the mark module embeds no data URL");
  assert.ok(!module.includes("http"), "the mark module references no URL");
});

test("the rendered mark is decorative in every variant", () => {
  for (const id of [...markIds, "antigravity", "orvlet", "orvlet-acp", "gemini", null]) {
    const html = renderToStaticMarkup(createElement(AgentProviderIcon, { agentId: id }));
    assert.match(html, /aria-hidden="true"/u, String(id));
    assert.doesNotMatch(html, /role="img"/u, String(id));
  }
  const antigravity = renderToStaticMarkup(createElement(AgentProviderIcon, { agentId: "antigravity" }));
  assert.match(antigravity, /data-brand-monogram="A"/u, "Antigravity draws the neutral monogram");
  assert.doesNotMatch(antigravity, /<img|\.png|data:image/u);
  const muse = renderToStaticMarkup(createElement(AgentProviderIcon, { agentId: "muse" }));
  assert.match(muse, /<linearGradient/u);
  const fallback = renderToStaticMarkup(createElement(AgentProviderIcon, { agentId: "gemini" }));
  assert.match(fallback, /lucide-bot/u, "an unknown agent draws the generic Bot icon");
});
