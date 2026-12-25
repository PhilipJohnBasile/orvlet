import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { useRelevance } from "../src/settings/model-library/useRelevance.js";
import type {
  OrvletRelevanceRequest,
  OrvletRelevanceResult,
} from "@orvlet/shared/orvlet-engine-relevance";

type Service = Parameters<typeof useRelevance>[0];
const model = "bert-reranker:/tmp/checkpoint";
const input = { model, query: "Germany?", documents: ["Berlin", "Paris"] };
function response(request: OrvletRelevanceRequest): OrvletRelevanceResult {
  return {
    requestId: request.requestId,
    model: request.model,
    scoring: "bert-cross-encoder-logit",
    promptTokens: 10,
    elapsedMs: 12,
    results: request.documents.map((text, index) => ({ index, score: index === 0 ? 8 : -4, text })),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function harness(service: Service, selectedModel = model) {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const names = ["window", "document", "navigator", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let result!: ReturnType<typeof useRelevance>;
  function Consumer({ owner, choice }: { owner: Service; choice: string }) {
    result = useRelevance(owner, choice);
    return null;
  }
  await act(async () =>
    root.render(createElement(Consumer, { owner: service, choice: selectedModel })),
  );
  return {
    get current() {
      return result;
    },
    async replace(owner: Service, choice = selectedModel) {
      await act(async () => root.render(createElement(Consumer, { owner, choice })));
    },
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        const descriptor = prior.get(name);
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

test("rapid Rank actions admit once, Stop fences late scores and a later explicit run succeeds", async () => {
  const held = deferred<OrvletRelevanceResult>(),
    stopping = deferred<boolean>();
  const requests: OrvletRelevanceRequest[] = [],
    cancelled: string[] = [];
  const service: Service = {
    rankOrvletEngineDocuments: async (request) => {
      requests.push(request);
      return requests.length === 1 ? held.promise : response(request);
    },
    cancelOrvletEngineDocumentRanking: (id) => {
      cancelled.push(id);
      return stopping.promise;
    },
  };
  const h = await harness(service);
  try {
    let first!: Promise<void>, stop!: Promise<void>;
    await act(async () => {
      first = h.current.rank(input);
      void h.current.rank(input);
    });
    assert.equal(requests.length, 1);
    assert.equal(h.current.phase, "ranking");
    await act(async () => {
      stop = h.current.stop();
    });
    assert.equal(h.current.phase, "stopping");
    assert.deepEqual(cancelled, [requests[0]!.requestId]);
    await act(async () => {
      held.resolve(response(requests[0]!));
      await first;
    });
    assert.equal(h.current.result, null);
    assert.equal(h.current.phase, "stopping");
    await act(async () => h.current.rank(input));
    assert.equal(requests.length, 1);
    await act(async () => {
      stopping.resolve(true);
      await stop;
    });
    assert.equal(h.current.phase, "idle");
    assert.equal(h.current.note, "Ranking stopped.");
    await act(async () => h.current.rank(input));
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0]!.requestId, requests[1]!.requestId);
    assert.equal(h.current.result?.results[1]?.score, -4);
    await act(async () => h.current.clear());
    assert.equal(h.current.result, null);
  } finally {
    await h.close();
  }
});

test("changing Host cancels the old owner; its late response cannot unlock or overwrite the new run", async () => {
  const old = deferred<OrvletRelevanceResult>(),
    fresh = deferred<OrvletRelevanceResult>();
  let oldRequest!: OrvletRelevanceRequest, newRequest!: OrvletRelevanceRequest;
  const stops: string[] = [];
  const firstService: Service = {
    rankOrvletEngineDocuments: (request) => {
      oldRequest = request;
      return old.promise;
    },
    cancelOrvletEngineDocumentRanking: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const secondService: Service = {
    rankOrvletEngineDocuments: (request) => {
      newRequest = request;
      return fresh.promise;
    },
    cancelOrvletEngineDocumentRanking: async () => true,
  };
  const h = await harness(firstService);
  try {
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => {
      first = h.current.rank(input);
    });
    await h.replace(secondService);
    assert.deepEqual(stops, [oldRequest.requestId]);
    await act(async () => {
      second = h.current.rank(input);
    });
    await act(async () => {
      old.resolve(response(oldRequest));
      await first;
    });
    assert.equal(h.current.result, null);
    assert.equal(h.current.phase, "ranking");
    await act(async () => {
      fresh.resolve(response(newRequest));
      await second;
    });
    assert.equal(h.current.result?.requestId, newRequest.requestId);
    assert.equal(h.current.phase, "idle");
  } finally {
    await h.close();
  }
});

test("a changed checkpoint cancels its pending run and unmount cancels the next exact request", async () => {
  const held = deferred<OrvletRelevanceResult>();
  let request!: OrvletRelevanceRequest;
  const stops: string[] = [];
  const service: Service = {
    rankOrvletEngineDocuments: (value) => {
      request = value;
      return held.promise;
    },
    cancelOrvletEngineDocumentRanking: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const h = await harness(service);
  let running!: Promise<void>;
  await act(async () => {
    running = h.current.rank(input);
  });
  const firstId = request.requestId;
  await h.replace(service, "bert-reranker:/tmp/new");
  assert.deepEqual(stops, [firstId]);
  await act(async () => {
    held.resolve(response(request));
    await running;
  });
  assert.equal(h.current.result, null);
  const next = deferred<OrvletRelevanceResult>();
  const nextService: Service = {
    ...service,
    rankOrvletEngineDocuments: (value) => {
      request = value;
      return next.promise;
    },
  };
  await h.replace(nextService, model);
  await act(async () => {
    running = h.current.rank(input);
  });
  const second = request;
  await h.close();
  assert.deepEqual(stops, [firstId, second.requestId]);
  next.resolve(response(second));
  await running;
});

test("foreign responses and cancellation transport failures remain actionable without publishing scores", async () => {
  const held = deferred<OrvletRelevanceResult>();
  let request!: OrvletRelevanceRequest;
  let calls = 0;
  const h = await harness({
    rankOrvletEngineDocuments: (value) => {
      request = value;
      calls++;
      return calls === 1
        ? Promise.resolve({ ...response(value), model: "bert-reranker:/wrong" })
        : held.promise;
    },
    cancelOrvletEngineDocumentRanking: async () => {
      throw new Error("Control endpoint unavailable.");
    },
  });
  try {
    await act(async () => h.current.rank(input));
    assert.equal(h.current.result, null);
    assert.match(h.current.error!, /different request/);
    let run!: Promise<void>;
    await act(async () => {
      run = h.current.rank(input);
    });
    await act(async () => h.current.stop());
    assert.match(h.current.error!, /could not confirm cancellation/);
    assert.equal(h.current.phase, "idle");
    await act(async () => {
      held.resolve(response(request));
      await run;
    });
    assert.equal(h.current.result, null);
  } finally {
    await h.close();
  }
});
