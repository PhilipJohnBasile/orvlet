// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Node-API binding for the Orvlet in-process inference library, C ABI version 1
// (specs/orvlet-engine-ffi-v153-row1220.md). The library is loaded with dlopen and never unloaded.
// Every native callback reaches JavaScript through a thread-safe function, which also keeps the
// event loop alive until the operation's single callback has run.

#include <node_api.h>

#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <string>

typedef void (*InferenceCallback)(void *, uint64_t, char *);
typedef uint32_t (*AbiVersionFn)(void);
typedef uint64_t (*CreateFn)(uint32_t, const char *, char **);
typedef uint64_t (*ModelsFn)(uint64_t, int32_t, InferenceCallback, void *);
typedef uint64_t (*LoadFn)(uint64_t, const char *, InferenceCallback, void *);
typedef uint64_t (*CompleteFn)(uint64_t, const char *, InferenceCallback, void *);
typedef uint64_t (*CompleteStreamFn)(uint64_t, const char *, InferenceCallback, InferenceCallback, void *);
typedef uint64_t (*UnloadFn)(uint64_t, InferenceCallback, void *);
typedef int32_t (*CancelFn)(uint64_t, uint64_t);
typedef uint64_t (*CloseFn)(uint64_t, InferenceCallback, void *);
typedef uint64_t (*LiveFn)(void);
typedef void (*FreeStringFn)(char *);

struct Api {
  AbiVersionFn abi_version = nullptr;
  CreateFn create = nullptr;
  ModelsFn models = nullptr;
  LoadFn load = nullptr;
  CompleteFn complete = nullptr;
  CompleteStreamFn complete_stream = nullptr;
  UnloadFn unload = nullptr;
  CancelFn cancel = nullptr;
  CloseFn close = nullptr;
  LiveFn live_handles = nullptr;
  FreeStringFn free_string = nullptr;
};

struct Engine {
  Api api;
  uint64_t handle = 0;
  std::atomic<bool> closed{false};
};

struct Job {
  napi_deferred deferred = nullptr;
  napi_threadsafe_function function = nullptr;
  napi_ref on_delta_ref = nullptr;
  FreeStringFn free_string = nullptr;
};

struct Event {
  bool is_delta = false;
  char *payload = nullptr;
};

enum class Operation { Models, Load, Complete, CompleteStream, Unload, Close };

static const char *kRefused =
    R"({"ok":false,"result":null,"error":{"code":"closed","message":"The inference runtime refused the request because it is closed or closing."}})";
static const char *kNoResponse =
    R"({"ok":false,"result":null,"error":{"code":"empty_response","message":"The native inference library returned no response."}})";

static napi_value throw_error(napi_env env, const char *code, const char *message) {
  napi_throw_error(env, code, message);
  return nullptr;
}

static bool read_string(napi_env env, napi_value value, std::string *result, size_t limit) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > limit) return false;
  result->resize(length + 1);
  size_t written = 0;
  if (napi_get_value_string_utf8(env, value, result->data(), length + 1, &written) != napi_ok || written != length) return false;
  result->resize(length);
  return true;
}

template <typename T>
static bool load_symbol(void *library, const char *name, T *destination) {
  void *symbol = dlsym(library, name);
  if (!symbol) return false;
  static_assert(sizeof(symbol) == sizeof(T));
  std::memcpy(destination, &symbol, sizeof(T));
  return true;
}

/* Closes a runtime nobody closed before its JavaScript handle was collected; nobody awaits it. */
static void release_unawaited(void *context, uint64_t, char *response_json) {
  reinterpret_cast<FreeStringFn>(context)(response_json);
}

static void finalize_engine(napi_env, void *data, void *) {
  auto *engine = static_cast<Engine *>(data);
  if (engine->handle && !engine->closed.exchange(true)) {
    engine->api.close(engine->handle, release_unawaited, reinterpret_cast<void *>(engine->api.free_string));
  }
  delete engine;
}

static Engine *engine_of(napi_env env, napi_value value) {
  Engine *engine = nullptr;
  if (napi_get_value_external(env, value, reinterpret_cast<void **>(&engine)) != napi_ok || !engine || !engine->handle) return nullptr;
  return engine;
}

// create(libraryPath, abiVersion, configurationJson) -> external
static napi_value create_engine(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 3) {
    return throw_error(env, "invalid_input", "create expects a library path, an ABI version and configuration JSON.");
  }
  std::string path, configuration;
  uint32_t abi = 0;
  if (!read_string(env, args[0], &path, 4096) || path.empty() || path.front() != '/' ||
      napi_get_value_uint32(env, args[1], &abi) != napi_ok || !read_string(env, args[2], &configuration, 65536)) {
    return throw_error(env, "invalid_input", "create requires an absolute library path, an ABI version and configuration JSON.");
  }
  void *library = dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
  if (!library) return throw_error(env, "library_load_failed", dlerror());
  auto *engine = new Engine();
  Api &api = engine->api;
  if (!load_symbol(library, "orvlet_inference_abi_version", &api.abi_version) ||
      !load_symbol(library, "orvlet_inference_create", &api.create) ||
      !load_symbol(library, "orvlet_inference_models", &api.models) ||
      !load_symbol(library, "orvlet_inference_load", &api.load) ||
      !load_symbol(library, "orvlet_inference_complete", &api.complete) ||
      !load_symbol(library, "orvlet_inference_complete_stream", &api.complete_stream) ||
      !load_symbol(library, "orvlet_inference_unload", &api.unload) ||
      !load_symbol(library, "orvlet_inference_cancel", &api.cancel) ||
      !load_symbol(library, "orvlet_inference_close", &api.close) ||
      !load_symbol(library, "orvlet_inference_live_handles", &api.live_handles) ||
      !load_symbol(library, "orvlet_inference_free_string", &api.free_string)) {
    delete engine;
    return throw_error(env, "library_symbol_missing", "The library is missing one or more Orvlet inference ABI 1 symbols.");
  }
  if (api.abi_version() != abi) {
    std::string message = "The library implements inference ABI " + std::to_string(api.abi_version()) +
        "; this binding needs ABI " + std::to_string(abi) + ".";
    delete engine;
    return throw_error(env, "abi_mismatch", message.c_str());
  }
  char *error_json = nullptr;
  engine->handle = api.create(abi, configuration.c_str(), &error_json);
  if (!engine->handle) {
    std::string message = error_json ? error_json : "The native inference runtime could not be created.";
    if (error_json) api.free_string(error_json);
    delete engine;
    return throw_error(env, "invalid_configuration", message.c_str());
  }
  napi_value external;
  if (napi_create_external(env, engine, finalize_engine, nullptr, &external) != napi_ok) {
    engine->api.close(engine->handle, release_unawaited, reinterpret_cast<void *>(engine->api.free_string));
    delete engine;
    return throw_error(env, "allocation_failed", "Could not allocate the native inference handle.");
  }
  return external;
}

static void finalize_job(napi_env env, void *data, void *) {
  auto *job = static_cast<Job *>(data);
  if (env && job->on_delta_ref) {
    napi_delete_reference(env, job->on_delta_ref);
    job->on_delta_ref = nullptr;
  }
  delete job;
}

static void call_js(napi_env env, napi_value, void *context, void *data) {
  auto *job = static_cast<Job *>(context);
  auto *event = static_cast<Event *>(data);
  if (!event) return;
  char *payload = event->payload;
  const bool is_delta = event->is_delta;
  delete event;

  if (is_delta) {
    if (env && job->on_delta_ref && payload) {
      napi_value fn = nullptr;
      napi_value undefined = nullptr;
      napi_value arg = nullptr;
      if (napi_get_reference_value(env, job->on_delta_ref, &fn) == napi_ok && fn &&
          napi_get_undefined(env, &undefined) == napi_ok &&
          napi_create_string_utf8(env, payload, NAPI_AUTO_LENGTH, &arg) == napi_ok) {
        if (napi_call_function(env, undefined, fn, 1, &arg, nullptr) == napi_pending_exception) {
          napi_value ignored = nullptr;
          napi_get_and_clear_last_exception(env, &ignored);
        }
      }
    }
    if (payload) job->free_string(payload);
    return;
  }

  if (env) {
    napi_value value;
    napi_create_string_utf8(env, payload ? payload : kNoResponse, NAPI_AUTO_LENGTH, &value);
    napi_resolve_deferred(env, job->deferred, value);
    if (job->on_delta_ref) {
      napi_delete_reference(env, job->on_delta_ref);
      job->on_delta_ref = nullptr;
    }
  }
  if (payload) job->free_string(payload);
  napi_release_threadsafe_function(job->function, napi_tsfn_release);
}

static void receive_delta(void *context, uint64_t, char *delta_json) {
  auto *job = static_cast<Job *>(context);
  auto *event = new Event{true, delta_json};
  if (napi_call_threadsafe_function(job->function, event, napi_tsfn_blocking) != napi_ok) {
    delete event;
    if (delta_json) job->free_string(delta_json);
  }
}

static void receive_response(void *context, uint64_t, char *response_json) {
  auto *job = static_cast<Job *>(context);
  auto *event = new Event{false, response_json};
  if (napi_call_threadsafe_function(job->function, event, napi_tsfn_blocking) != napi_ok) {
    // The environment is shutting down; nothing awaits this result.
    delete event;
    if (response_json) job->free_string(response_json);
  }
}

// Starts one operation and returns { operation: bigint, result: Promise<string> }.
static napi_value start(
    napi_env env,
    napi_value engine_value,
    Operation operation,
    const std::string *text,
    bool refresh,
    napi_value on_delta = nullptr) {
  Engine *engine = engine_of(env, engine_value);
  if (!engine) return throw_error(env, "invalid_handle", "The inference runtime handle is unavailable.");
  auto *job = new Job();
  job->free_string = engine->api.free_string;
  if (on_delta) {
    if (napi_create_reference(env, on_delta, 1, &job->on_delta_ref) != napi_ok) {
      delete job;
      return throw_error(env, "queue_failed", "Could not retain the delta callback.");
    }
  }
  napi_value promise, name;
  napi_create_promise(env, &job->deferred, &promise);
  napi_create_string_utf8(env, "orvlet-inference", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, nullptr, nullptr, name, 0, 1, job, finalize_job, job, call_js, &job->function) != napi_ok) {
    if (job->on_delta_ref) napi_delete_reference(env, job->on_delta_ref);
    delete job;
    return throw_error(env, "queue_failed", "Could not queue the native inference request.");
  }
  const Api &api = engine->api;
  uint64_t id = 0;
  switch (operation) {
    case Operation::Models: id = api.models(engine->handle, refresh ? 1 : 0, receive_response, job); break;
    case Operation::Load: id = api.load(engine->handle, text->c_str(), receive_response, job); break;
    case Operation::Complete: id = api.complete(engine->handle, text->c_str(), receive_response, job); break;
    case Operation::CompleteStream:
      id = api.complete_stream(engine->handle, text->c_str(), receive_delta, receive_response, job);
      break;
    case Operation::Unload: id = api.unload(engine->handle, receive_response, job); break;
    case Operation::Close:
      id = api.close(engine->handle, receive_response, job);
      if (id) engine->closed.store(true);
      break;
  }
  if (id == 0) {
    napi_value refused;
    napi_create_string_utf8(env, kRefused, NAPI_AUTO_LENGTH, &refused);
    napi_resolve_deferred(env, job->deferred, refused);
    if (job->on_delta_ref) {
      napi_delete_reference(env, job->on_delta_ref);
      job->on_delta_ref = nullptr;
    }
    napi_release_threadsafe_function(job->function, napi_tsfn_release);
  }
  napi_value result, operation_id;
  napi_create_object(env, &result);
  napi_create_bigint_uint64(env, id, &operation_id);
  napi_set_named_property(env, result, "operation", operation_id);
  napi_set_named_property(env, result, "result", promise);
  return result;
}

static bool arguments(napi_env env, napi_callback_info info, size_t expected, napi_value *args) {
  size_t argc = expected;
  return napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) == napi_ok && argc == expected;
}

static napi_value models(napi_env env, napi_callback_info info) {
  napi_value args[2];
  bool refresh = false;
  if (!arguments(env, info, 2, args) || napi_get_value_bool(env, args[1], &refresh) != napi_ok) {
    return throw_error(env, "invalid_input", "models expects a handle and a refresh flag.");
  }
  return start(env, args[0], Operation::Models, nullptr, refresh);
}

static napi_value load(napi_env env, napi_callback_info info) {
  napi_value args[2];
  std::string model;
  if (!arguments(env, info, 2, args) || !read_string(env, args[1], &model, 2048) || model.empty()) {
    return throw_error(env, "invalid_input", "load expects a handle and a model id.");
  }
  return start(env, args[0], Operation::Load, &model, false);
}

static napi_value complete(napi_env env, napi_callback_info info) {
  napi_value args[2];
  std::string request;
  if (!arguments(env, info, 2, args) || !read_string(env, args[1], &request, 1'048'576) || request.empty()) {
    return throw_error(env, "invalid_input", "complete expects a handle and request JSON.");
  }
  return start(env, args[0], Operation::Complete, &request, false);
}

static napi_value complete_stream(napi_env env, napi_callback_info info) {
  napi_value args[3];
  std::string request;
  napi_valuetype callback_type = napi_undefined;
  if (!arguments(env, info, 3, args) || !read_string(env, args[1], &request, 1'048'576) || request.empty() ||
      napi_typeof(env, args[2], &callback_type) != napi_ok || callback_type != napi_function) {
    return throw_error(env, "invalid_input", "completeStream expects a handle, request JSON and an onDelta callback.");
  }
  return start(env, args[0], Operation::CompleteStream, &request, false, args[2]);
}

static napi_value unload(napi_env env, napi_callback_info info) {
  napi_value args[1];
  if (!arguments(env, info, 1, args)) return throw_error(env, "invalid_input", "unload expects a handle.");
  return start(env, args[0], Operation::Unload, nullptr, false);
}

static napi_value close_engine(napi_env env, napi_callback_info info) {
  napi_value args[1];
  if (!arguments(env, info, 1, args)) return throw_error(env, "invalid_input", "close expects a handle.");
  return start(env, args[0], Operation::Close, nullptr, false);
}

static napi_value cancel(napi_env env, napi_callback_info info) {
  napi_value args[2];
  uint64_t operation = 0;
  bool lossless = false;
  if (!arguments(env, info, 2, args) || napi_get_value_bigint_uint64(env, args[1], &operation, &lossless) != napi_ok || !lossless) {
    return throw_error(env, "invalid_input", "cancel expects a handle and an operation id.");
  }
  Engine *engine = engine_of(env, args[0]);
  if (!engine) return throw_error(env, "invalid_handle", "The inference runtime handle is unavailable.");
  napi_value result;
  napi_create_int32(env, engine->api.cancel(engine->handle, operation), &result);
  return result;
}

static napi_value live_handles(napi_env env, napi_callback_info info) {
  napi_value args[1];
  if (!arguments(env, info, 1, args)) return throw_error(env, "invalid_input", "liveHandles expects a handle.");
  Engine *engine = engine_of(env, args[0]);
  if (!engine) return throw_error(env, "invalid_handle", "The inference runtime handle is unavailable.");
  napi_value result;
  napi_create_bigint_uint64(env, engine->api.live_handles(), &result);
  return result;
}

static napi_value initialize(napi_env env, napi_value exports) {
  const struct {
    const char *name;
    napi_callback function;
  } methods[] = {
      {"create", create_engine}, {"models", models}, {"load", load}, {"complete", complete},
      {"completeStream", complete_stream}, {"unload", unload}, {"cancel", cancel}, {"close", close_engine},
      {"liveHandles", live_handles},
  };
  for (const auto &method : methods) {
    napi_value function;
    napi_create_function(env, method.name, NAPI_AUTO_LENGTH, method.function, nullptr, &function);
    napi_set_named_property(env, exports, method.name, function);
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
