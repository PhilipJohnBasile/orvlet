// Pure helpers for tests/fixtures/engine-lan-bonjour-peer-real-app.row559.mjs
// (specs/orvlet-engine-lan-sharing.md, "Verification"). Unit-tested by
// tests/engine-lan-bonjour-peer-row559-fixture.test.ts without Electron, an engine or a peer.
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * The folder this run writes its report and screenshots into. A missing or empty `base` is used
 * as is; a `base` that already holds anything (an earlier run's receipt) is never written to:
 * a new subfolder `run-<UTC time>-<pid>[-n]` is created inside it instead.
 */
export async function chooseFixtureOutput(base, { now = new Date(), pid = process.pid } = {}) {
  if (typeof base !== "string" || base.trim() === "") throw new Error("ORVLET_FIXTURE_OUTPUT is required");
  await mkdir(base, { recursive: true });
  if ((await readdir(base)).length === 0) return base;
  const stamp = now.toISOString().replace(/[:.]/gu, "-");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = join(base, `run-${stamp}-${pid}${attempt ? `-${attempt}` : ""}`);
    try {
      // Not recursive: creating it must fail if it already exists, so nothing is ever reused.
      await mkdir(candidate);
      return candidate;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error(`No free run folder under ${base}`);
}

/**
 * Attributes every `lan.request` / `lan.refused` engine event to its origin. The peer's source
 * address is peer evidence. One of this Mac's own addresses is accepted only when the same-host
 * parser check (ORVLET_ROW559_OWNER_SCRIPT_LOCAL=1) ran, and is reported apart; its request
 * without the key is meant to be refused. Anything else is unexpected and fails the run.
 */
export function attributeLanEvents(events, { peerSource, thisMacAddresses, sameHostParserCheck }) {
  const counts = () => ({ requests: 0, refused: 0 });
  const result = { peer: counts(), sameHostParserCheck: {}, unexpected: [] };
  const own = new Set(thisMacAddresses);
  for (const entry of events) {
    if (entry.event !== "lan.request" && entry.event !== "lan.refused") continue;
    const client = entry.fields?.client;
    let bucket;
    if (client && client === peerSource && !own.has(client)) bucket = result.peer;
    else if (client && sameHostParserCheck && own.has(client)) bucket = result.sameHostParserCheck[client] ??= counts();
    else {
      result.unexpected.push({ event: entry.event, client: client ?? null, reason: own.has(client)
        ? "this Mac's own address, but the same-host parser check did not run"
        : "neither the peer nor this Mac" });
      continue;
    }
    if (entry.event === "lan.refused") bucket.refused += 1;
    else bucket.requests += 1;
  }
  return result;
}

/**
 * The card's client row prefix for one client's attributed counts. The engine counts a refused
 * request as a request too, so the card's total is requests + refused (engineMonitorShared.ts
 * `lanClientText`).
 */
export function expectedClientRowPrefix(address, { requests, refused }) {
  const total = requests + refused;
  return [address, `${total} ${total === 1 ? "request" : "requests"}`, refused ? `${refused} refused` : undefined]
    .filter(Boolean).join(" · ");
}

/** Whether a rendered client row shows exactly these counts (ignores "open" and "last seen" parts). */
export function clientRowMatches(rowText, address, counts) {
  const shown = rowText.replace(/\s+/gu, " ").trim().split(" · ")
    .filter((part) => !/^\d+ open$/u.test(part) && !part.startsWith("last seen"))
    .join(" · ");
  return shown === expectedClientRowPrefix(address, counts);
}
