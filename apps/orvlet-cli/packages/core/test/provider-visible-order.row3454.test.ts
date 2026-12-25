// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/provider-visible-order.row3454.test.ts
// Row 3454 item (4): deterministic MCP tool-list canonicalization at the provider-visible
// boundary. `orderProviderVisibleToolContracts` is the final ordering in
// `filterRuntimeVisibleTools`; non-reference tools (local, extension and
// `mcp__<server>__<tool>` tools) must sort deterministically by name so the list sent to
// the model is a pure function of the visible tool set, independent of registry insertion
// or MCP reconnect order (specs/dec-2026-audit-council-upgrades.md).
import assert from "node:assert/strict";
import test from "node:test";
import { orderProviderVisibleToolContracts } from "../src/tool/provider-visible-order.ts";

const tool = (name: string) => ({ name });

test("non-reference tools sort by name regardless of input order", () => {
  const forward = orderProviderVisibleToolContracts([
    tool("mcp__zeta__read"),
    tool("mcp__alpha__write"),
    tool("MemoryRetain"),
    tool("mcp__alpha__read"),
    tool("Canvas"),
  ]).map((entry) => entry.name);
  const reversed = orderProviderVisibleToolContracts([
    tool("Canvas"),
    tool("mcp__alpha__read"),
    tool("MemoryRetain"),
    tool("mcp__alpha__write"),
    tool("mcp__zeta__read"),
  ]).map((entry) => entry.name);
  assert.deepEqual(forward, reversed);
  // MCP names sort by server, then tool; local tools interleave by the same name order.
  assert.deepEqual(forward, [
    "Canvas",
    "mcp__alpha__read",
    "mcp__alpha__write",
    "mcp__zeta__read",
    "MemoryRetain",
  ]);
});

test("reference tools stay first and sorted, local tools follow sorted", () => {
  const names = orderProviderVisibleToolContracts([
    tool("mcp__beta__ping"),
    tool("Write"),
    tool("Bash"),
    tool("ext__notes__search"),
    tool("Read"),
  ]).map((entry) => entry.name);
  assert.deepEqual(names, ["Bash", "Read", "Write", "ext__notes__search", "mcp__beta__ping"]);
});

test("names that collate equal still order deterministically by code unit", () => {
  const forward = orderProviderVisibleToolContracts([tool("mcp__a__Read"), tool("mcp__a__read")]).map(
    (entry) => entry.name,
  );
  const reversed = orderProviderVisibleToolContracts([tool("mcp__a__read"), tool("mcp__a__Read")]).map(
    (entry) => entry.name,
  );
  assert.deepEqual(forward, reversed);
  assert.deepEqual([...forward].sort(), ["mcp__a__Read", "mcp__a__read"]);
});

test("input array is not mutated and empty input stays empty", () => {
  const input = [tool("mcp__b__x"), tool("mcp__a__x")];
  const ordered = orderProviderVisibleToolContracts(input);
  assert.deepEqual(input.map((entry) => entry.name), ["mcp__b__x", "mcp__a__x"]);
  assert.deepEqual(ordered.map((entry) => entry.name), ["mcp__a__x", "mcp__b__x"]);
  assert.deepEqual(orderProviderVisibleToolContracts([]), []);
});
