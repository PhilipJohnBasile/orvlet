import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import { useT5TextGeneration } from "../src/settings/model-library/useT5TextGeneration.js";
import type {
  OrvletT5GenerationRequest,
  OrvletT5GenerationResult,
} from "@orvlet/shared/orvlet-engine-t5-tasks";

type Service = Parameters<typeof useT5TextGeneration>[0];
const model = "t5-task:/tmp/checkpoint";
const input = { model, text: "Transform this text." };
function response(request: OrvletT5GenerationRequest): OrvletT5GenerationResult {
  return {
    requestId: request.requestId,
    model: request.model,
    task: request.task ?? null,
    object: "seq2seq.generation",
    text: "Generated result.",
    token_ids: [0, 31, 1],
    finish_reason: "eos",
    usage: { input_tokens: 5, output_tokens: 2 },
    elapsedMs: 12,
    generation_policy: {
      max_length: 20,
      min_length: 0,
      num_beams: 1,
      early_stopping: false,
      length_penalty: 1,
      no_repeat_ngram_size: 0,
      decoder_start_token_id: 0,
      eos_token_id: 1,
      pad_token_id: 0,
    },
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
  let result!: ReturnType<typeof useT5TextGeneration>;
  function Consumer({ owner, choice }: { owner: Service; choice: string }) {
    result = useT5TextGeneration(owner, choice);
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

test("rapid Generate actions admit once, Stop fences late outputs and a later explicit run succeeds", async () => {
  const held = deferred<OrvletT5GenerationResult>(),
    stopping = deferred<boolean>();
  const requests: OrvletT5GenerationRequest[] = [],
    cancelled: string[] = [];
  const service: Service = {
    generateOrvletEngineT5Text: async (request) => {
      requests.push(request);
      return requests.length === 1 ? held.promise : response(request);
    },
    cancelOrvletEngineT5Generation: (id) => {
      cancelled.push(id);
      return stopping.promise;
    },
  };
  const h = await harness(service);
  try {
    let first!: Promise<void>, stop!: Promise<void>;
    await act(async () => {
      first = h.current.generate(input);
      void h.current.generate(input);
    });
    assert.equal(requests.length, 1);
    assert.equal(h.current.phase, "generating");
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
    await act(async () => h.current.generate(input));
    assert.equal(requests.length, 1);
    await act(async () => {
      stopping.resolve(true);
      await stop;
    });
    assert.equal(h.current.phase, "idle");
    assert.equal(h.current.note, "Text generation stopped.");
    await act(async () => h.current.generate(input));
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0]!.requestId, requests[1]!.requestId);
    assert.equal(h.current.result?.text, "Generated result.");
    await act(async () => h.current.clear());
    assert.equal(h.current.result, null);
  } finally {
    await h.close();
  }
});

test("changing Host cancels the old owner; its late response cannot unlock or overwrite the new run", async () => {
  const old = deferred<OrvletT5GenerationResult>(),
    fresh = deferred<OrvletT5GenerationResult>();
  let oldRequest!: OrvletT5GenerationRequest, newRequest!: OrvletT5GenerationRequest;
  const stops: string[] = [];
  const firstService: Service = {
    generateOrvletEngineT5Text: (request) => {
      oldRequest = request;
      return old.promise;
    },
    cancelOrvletEngineT5Generation: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const secondService: Service = {
    generateOrvletEngineT5Text: (request) => {
      newRequest = request;
      return fresh.promise;
    },
    cancelOrvletEngineT5Generation: async () => true,
  };
  const h = await harness(firstService);
  try {
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => {
      first = h.current.generate(input);
    });
    await h.replace(secondService);
    assert.deepEqual(stops, [oldRequest.requestId]);
    await act(async () => {
      second = h.current.generate(input);
    });
    await act(async () => {
      old.resolve(response(oldRequest));
      await first;
    });
    assert.equal(h.current.result, null);
    assert.equal(h.current.phase, "generating");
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
  const held = deferred<OrvletT5GenerationResult>();
  let request!: OrvletT5GenerationRequest;
  const stops: string[] = [];
  const service: Service = {
    generateOrvletEngineT5Text: (value) => {
      request = value;
      return held.promise;
    },
    cancelOrvletEngineT5Generation: async (id) => {
      stops.push(id);
      return true;
    },
  };
  const h = await harness(service);
  let running!: Promise<void>;
  await act(async () => {
    running = h.current.generate(input);
  });
  const firstId = request.requestId;
  await h.replace(service, "t5-task:/tmp/new");
  assert.deepEqual(stops, [firstId]);
  await act(async () => {
    held.resolve(response(request));
    await running;
  });
  assert.equal(h.current.result, null);
  const next = deferred<OrvletT5GenerationResult>();
  const nextService: Service = {
    ...service,
    generateOrvletEngineT5Text: (value) => {
      request = value;
      return next.promise;
    },
  };
  await h.replace(nextService, model);
  await act(async () => {
    running = h.current.generate(input);
  });
  const second = request;
  await h.close();
  assert.deepEqual(stops, [firstId, second.requestId]);
  next.resolve(response(second));
  await running;
});

test("foreign responses and cancellation transport failures remain actionable without publishing scores", async () => {
  const held = deferred<OrvletT5GenerationResult>();
  let request!: OrvletT5GenerationRequest;
  let calls = 0;
  const h = await harness({
    generateOrvletEngineT5Text: (value) => {
      request = value;
      calls++;
      return calls === 1
        ? Promise.resolve({ ...response(value), model: "t5-task:/wrong" })
        : held.promise;
    },
    cancelOrvletEngineT5Generation: async () => {
      throw new Error("Control endpoint unavailable.");
    },
  });
  try {
    await act(async () => h.current.generate(input));
    assert.equal(h.current.result, null);
    assert.match(h.current.error!, /different request/);
    let run!: Promise<void>;
    await act(async () => {
      run = h.current.generate(input);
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

test("false native cancellation acknowledgement stops presentation without claiming engine cancellation", async () => {
  const held = deferred<OrvletT5GenerationResult>();
  let request!: OrvletT5GenerationRequest;
  const h = await harness({
    generateOrvletEngineT5Text: async (value) => {
      request = value;
      return held.promise;
    },
    cancelOrvletEngineT5Generation: async () => false,
  });
  try {
    let work!: Promise<void>;
    await act(async () => {
      work = h.current.generate(input);
    });
    await act(async () => h.current.stop());
    assert.equal(h.current.note, "Response stopped. No active engine request remained to cancel.");
    assert.equal(h.current.phase, "idle");
    await act(async () => {
      held.resolve(response(request));
      await work;
    });
    assert.equal(h.current.result, null);
  } finally {
    await h.close();
  }
});

test("a different original task result is refused and an old selected model cannot dispatch", async () => {
  let calls = 0;
  const h = await harness({
    generateOrvletEngineT5Text: async (request) => {
      calls++;
      return { ...response(request), task: "summarization" };
    },
    cancelOrvletEngineT5Generation: async () => true,
  });
  try {
    await act(async () => h.current.generate(input));
    assert.equal(h.current.result, null);
    assert.match(h.current.error!, /different request/);
    await act(async () => h.current.generate({ ...input, model: "t5-task:/tmp/stale" }));
    assert.equal(calls, 1);
    assert.match(h.current.error!, /current T5 checkpoint/);
  } finally {
    await h.close();
  }
});
