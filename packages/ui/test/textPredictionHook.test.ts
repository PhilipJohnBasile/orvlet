import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { useTextPrediction } from "../src/settings/model-library/useTextPrediction.js";
import type {
  OrvletTextPredictionRequest,
  OrvletTextPredictionResult,
} from "@orvlet/shared/orvlet-engine-bert-tasks";

type Service = Parameters<typeof useTextPrediction>[0];
const model = "bert-task:/tmp/checkpoint";
const input = { model, task: "fill-mask" as const, text: "The [MASK].", topK: 2 };
function response(request: OrvletTextPredictionRequest): OrvletTextPredictionResult {
  return {
    requestId: request.requestId,
    model: request.model,
    object: "encoder_prediction",
    task: "fill-mask",
    input_ids: [101, 25, 103, 26, 102],
    token_type_ids: [0, 0, 0, 0, 0],
    usage: { prompt_tokens: 5, total_tokens: 5 },
    elapsedMs: 12,
    execution: {
      engine: "mlx-swift",
      neural_device: "gpu",
      precision: "float32",
      preprocessing: "cpu",
      postprocessing: "cpu",
    },
    predictions: [
      {
        position: 2,
        candidates: [
          { token_id: 31, token: "city", logit: 8, probability: 0.7, text: "the city." },
          { token_id: 32, token: "town", logit: -4, probability: 0.2, text: "the town." },
        ],
      },
    ],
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
  let result!: ReturnType<typeof useTextPrediction>;
  function Consumer({ owner, choice }: { owner: Service; choice: string }) {
    result = useTextPrediction(owner, choice);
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

test("rapid Predict actions admit once, Stop fences late predictions and a later explicit run succeeds", async () => {
  const held = deferred<OrvletTextPredictionResult>(),
    stopping = deferred<boolean>();
  const requests: OrvletTextPredictionRequest[] = [],
    cancelled: string[] = [];
  const service: Service = {
    predictOrvletEngineText: async (request) => {
      requests.push(request);
      return requests.length === 1 ? held.promise : response(request);
    },
    cancelOrvletEngineTextPrediction: (id) => {
      cancelled.push(id);
      return stopping.promise;
    },
  };
  const h = await harness(service);
  try {
    let first!: Promise<void>, stop!: Promise<void>;
    await act(async () => {
      first = h.current.predict(input);
      void h.current.predict(input);
    });
    assert.equal(requests.length, 1);
    assert.equal(h.current.phase, "predicting");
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
    await act(async () => h.current.predict(input));
    assert.equal(requests.length, 1);
    await act(async () => {
      stopping.resolve(true);
      await stop;
    });
    assert.equal(h.current.phase, "idle");
    assert.equal(h.current.note, "Prediction stopped.");
    await act(async () => h.current.predict(input));
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0]!.requestId, requests[1]!.requestId);
    assert.equal(
      h.current.result?.task === "fill-mask"
        ? h.current.result.predictions[0]?.candidates[1]?.logit
        : undefined,
      -4,
    );
    await act(async () => h.current.clear());
    assert.equal(h.current.result, null);
  } finally {
    await h.close();
  }
});

test("changing Host cancels the old owner; its late response cannot unlock or overwrite the new run", async () => {
  const old = deferred<OrvletTextPredictionResult>(),
    fresh = deferred<OrvletTextPredictionResult>();
  let oldRequest!: OrvletTextPredictionRequest, newRequest!: OrvletTextPredictionRequest;
  const stops: string[] = [];
  const firstService: Service = {
    predictOrvletEngineText: (request) => {
      oldRequest = request;
      return old.promise;
    },
    cancelOrvletEngineTextPrediction: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const secondService: Service = {
    predictOrvletEngineText: (request) => {
      newRequest = request;
      return fresh.promise;
    },
    cancelOrvletEngineTextPrediction: async () => true,
  };
  const h = await harness(firstService);
  try {
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => {
      first = h.current.predict(input);
    });
    await h.replace(secondService);
    assert.deepEqual(stops, [oldRequest.requestId]);
    await act(async () => {
      second = h.current.predict(input);
    });
    await act(async () => {
      old.resolve(response(oldRequest));
      await first;
    });
    assert.equal(h.current.result, null);
    assert.equal(h.current.phase, "predicting");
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
  const held = deferred<OrvletTextPredictionResult>();
  let request!: OrvletTextPredictionRequest;
  const stops: string[] = [];
  const service: Service = {
    predictOrvletEngineText: (value) => {
      request = value;
      return held.promise;
    },
    cancelOrvletEngineTextPrediction: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const h = await harness(service);
  let running!: Promise<void>;
  await act(async () => {
    running = h.current.predict(input);
  });
  const firstId = request.requestId;
  await h.replace(service, "bert-task:/tmp/new");
  assert.deepEqual(stops, [firstId]);
  await act(async () => {
    held.resolve(response(request));
    await running;
  });
  assert.equal(h.current.result, null);
  const next = deferred<OrvletTextPredictionResult>();
  const nextService: Service = {
    ...service,
    predictOrvletEngineText: (value) => {
      request = value;
      return next.promise;
    },
  };
  await h.replace(nextService, model);
  await act(async () => {
    running = h.current.predict(input);
  });
  const second = request;
  await h.close();
  assert.deepEqual(stops, [firstId, second.requestId]);
  next.resolve(response(second));
  await running;
});

test("foreign responses and cancellation transport failures remain actionable without publishing scores", async () => {
  const held = deferred<OrvletTextPredictionResult>();
  let request!: OrvletTextPredictionRequest;
  let calls = 0;
  const h = await harness({
    predictOrvletEngineText: (value) => {
      request = value;
      calls++;
      return calls === 1
        ? Promise.resolve({ ...response(value), model: "bert-task:/wrong" })
        : held.promise;
    },
    cancelOrvletEngineTextPrediction: async () => {
      throw new Error("Control endpoint unavailable.");
    },
  });
  try {
    await act(async () => h.current.predict(input));
    assert.equal(h.current.result, null);
    assert.match(h.current.error!, /different request/);
    let run!: Promise<void>;
    await act(async () => {
      run = h.current.predict(input);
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
