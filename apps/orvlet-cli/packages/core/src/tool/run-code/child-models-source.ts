// The `models` namespace of the RunCode program context (row 3401), extracted from
// child-source.ts so that file stays under the line limit. It runs inside the program context
// before the program, between the host namespace and the console definition, and shares the
// bootstrap's `done`, `sequence`, `pending` and `send` bindings. The session supplies a
// classify backend; the program context has no provider access. Defined once at bootstrap,
// like `host`, so kernel cells keep it; the bridge rejects with a ToolError when no backend
// was supplied. Plain string, no template substitutions, like the rest of child-source.ts.

export const MODELS_BOOTSTRAP = String.raw`
  var modelsClassify = function (request) {
    if (done) return Promise.reject(new Error("The program has already finished."));
    var payload;
    try {
      payload = JSON.stringify(request);
    } catch (error) {
      return Promise.reject(new TypeError("The input of models.classify must be JSON: " + error.message));
    }
    if (payload === undefined) {
      return Promise.reject(new TypeError("The input of models.classify must be a JSON object."));
    }
    sequence += 1;
    var id = "m" + sequence;
    return new Promise(function (resolve, reject) {
      pending.set(id, { resolve: resolve, reject: reject });
      send({ kind: "classify", id: id, request: JSON.parse(payload) });
    });
  };
  Object.defineProperty(globalThis, "models", {
    value: Object.freeze({ classify: modelsClassify }),
    writable: false,
    configurable: false,
    enumerable: false,
  });
`;
