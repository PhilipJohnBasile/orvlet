import type { OrderTrace } from "./causality-order.js";
import type { AnalysisCore, CoreSites } from "./core.js";
import type { TaintOcc } from "./domain.js";

/**
 * JSON encode/decode code for `AnalysisCore`.
 *
 * core's only non-localized data, and the only thing that blocks `JSON.stringify`, is the `Map` in `facts.*` and `types.*` —
 * they would be serialized to `{}`. Here we turn each Map into a **plain** `[key, value][]`:
 * keeping the entry order, and decoding restores it with `new Map(entries)`, so `serializeCore(decode(encode(c)))`
 * and `serializeCore(c)` are bit-for-bit identical; the graph computed on the frozen artifact matches the moment of export.
 *
 * `sites` and `trace` are plain objects, arrays and optional fields only, as follows: `JSON.stringify` loses values
 * that are `undefined`, and the decoder does **not** restore them — every projection is based on "field absence" rather than "field present as
 * undefined"; the two forms are equivalent. The only exception is the value of `joinPortTypes`: `(string | undefined)[]`
 * in that its `undefined` entries are written as `null` in JSON; encoding writes `null`, and decoding replaces them with
 * `undefined`, preserving the unknown-port-type gap through the round trip as `undefined` rather than `null`.
 */

/** Ordinary Map type: preserves the Map's entry order. */
export type MapEntries<V> = [string, V][];

export interface AnalysisCoreJson {
  /** Format version; the decoder only knows the version it recognizes — anything else is an error, not a guess. */
  version: 1;
  sites: CoreSites;
  facts: {
    askData: MapEntries<TaintOcc[]>;
    askActor: MapEntries<TaintOcc[]>;
    worldReadData: MapEntries<TaintOcc[]>;
    joinIn: MapEntries<TaintOcc[]>;
    fanoutIn: MapEntries<TaintOcc[]>;
    returnData: TaintOcc[];
  };
  trace: OrderTrace;
  types: {
    siteType: MapEntries<string>;
    /** The port type hole (`undefined`) is `null` here — JSON has no `undefined` in its number group. */
    joinPortTypes: MapEntries<(string | null)[]>;
  };
}

const VERSION = 1;

/** The core becomes the plain object passed directly to `JSON.stringify`; `sites` and `trace` share the original reference. */
export function encodeAnalysisCore(core: AnalysisCore): AnalysisCoreJson {
  return {
    facts: {
      askActor: [...core.facts.askActor],
      askData: [...core.facts.askData],
      fanoutIn: [...core.facts.fanoutIn],
      joinIn: [...core.facts.joinIn],
      returnData: core.facts.returnData,
      worldReadData: [...core.facts.worldReadData],
    },
    sites: core.sites,
    trace: core.trace,
    types: {
      joinPortTypes: [...core.types.joinPortTypes].map(([id, ports]) => [
        id,
        ports.map((port) => (port === undefined ? null : port)),
      ]),
      siteType: [...core.types.siteType],
    },
    version: VERSION,
  };
}

/** Reconstruct the core from its JSON form (Map preserves insertion order); an unknown version throws a normal `Error`. */
export function decodeAnalysisCore(json: AnalysisCoreJson): AnalysisCore {
  if (json.version !== VERSION) {
    throw new Error(`unsupported AnalysisCoreJson version ${String(json.version)} (expected ${VERSION})`);
  }
  return {
    facts: {
      askActor: new Map(json.facts.askActor),
      askData: new Map(json.facts.askData),
      fanoutIn: new Map(json.facts.fanoutIn),
      joinIn: new Map(json.facts.joinIn),
      returnData: json.facts.returnData,
      worldReadData: new Map(json.facts.worldReadData),
    },
    sites: json.sites,
    trace: json.trace,
    types: {
      joinPortTypes: new Map(
        json.types.joinPortTypes.map(([id, ports]) => [id, ports.map((port) => (port === null ? undefined : port))]),
      ),
      siteType: new Map(json.types.siteType),
    },
  };
}
