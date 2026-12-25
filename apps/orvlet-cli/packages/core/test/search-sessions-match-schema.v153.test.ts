import assert from "node:assert/strict";
import test from "node:test";
import type { SessionSearchPortResponse } from "@orvlet/contracts";
import { SearchSessionsOutputSchema } from "../../contracts/src/tools/search-sessions.ts";
import { orvletSessionSearchResponseSchema } from "../../../../../packages/shared/src/session-search.ts";

test("session-search protocol and model schemas accept semantic and hybrid matches", () => {
  for (const match of ["semantic", "hybrid"] as const) {
    const portResponse = { match, total: 0, results: [] } satisfies SessionSearchPortResponse;
    assert.equal(
      orvletSessionSearchResponseSchema.parse({ ok: true, ...portResponse }).match,
      match,
    );
    assert.equal(
      SearchSessionsOutputSchema.parse({
        status: "success",
        query: "recovery",
        match,
        total: 0,
        results: [],
      }).match,
      match,
    );
  }
});
