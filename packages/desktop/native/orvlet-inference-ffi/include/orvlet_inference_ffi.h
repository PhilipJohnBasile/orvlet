/* SPDX-License-Identifier: Apache-2.0 */
/* Copyright 2026 Orvlet contributors. */
/*
 * Orvlet in-process inference library, C ABI version 1
 * (specs/orvlet-engine-ffi-v153-row1220.md). Load libOrvletInferenceFFI.dylib, check
 * orvlet_inference_abi_version(), then create a runtime with the version this header names.
 */
#ifndef ORVLET_INFERENCE_FFI_H
#define ORVLET_INFERENCE_FFI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ORVLET_INFERENCE_ABI_VERSION 1u

/* A runtime handle: an opaque nonzero id, never a pointer. 0 means none or refused. */
typedef uint64_t orvlet_inference_handle;
/* An accepted operation: a nonzero id. 0 means the operation was refused. */
typedef uint64_t orvlet_inference_operation;

/*
 * Called exactly once for every accepted operation, on a background thread private to the handle,
 * with an allocated UTF-8 JSON envelope: {"ok":true,"result":...} or
 * {"ok":false,"error":{"code":"...","message":"..."}}. Release it with
 * orvlet_inference_free_string. Keep `context` valid until the callback has run. Do not block in a
 * callback waiting for another callback of the same handle.
 */
typedef void (*orvlet_inference_callback)(void *context, orvlet_inference_operation operation, char *response_json);

/* The ABI version the loaded library implements. */
uint32_t orvlet_inference_abi_version(void);

/*
 * Creates one runtime (one model host and memory governor). Pass ORVLET_INFERENCE_ABI_VERSION; any
 * other version is refused with error code "abi_mismatch". `configuration_json` may contain only
 * modelsDirectory, homeDirectory, stateDirectory (absolute paths), idleUnloadSeconds (0-86400) and
 * promptReuse. On failure 0 is returned and `error_json`, when not NULL, receives an allocated
 * envelope to release with orvlet_inference_free_string.
 */
orvlet_inference_handle orvlet_inference_create(
    uint32_t abi_version, const char *configuration_json, char **error_json);

/*
 * Operations run one at a time per handle, in submission order; any thread may submit. Each returns
 * a nonzero operation id when accepted, or 0 when refused (unknown or closing handle, NULL callback).
 */
orvlet_inference_operation orvlet_inference_models(
    orvlet_inference_handle handle, int32_t refresh, orvlet_inference_callback callback, void *context);
/* Loads a model already on this Mac through the handle's model host and memory admission. */
orvlet_inference_operation orvlet_inference_load(
    orvlet_inference_handle handle, const char *model, orvlet_inference_callback callback, void *context);
/* request_json: {"model","messages":[{"role":"system|user|assistant","content"}],"maxTokens"?,"temperature"?,"topP"?,"stop"?,"seed"?,"responseSchema"?,"tools"?,"topLogprobs"?} */
orvlet_inference_operation orvlet_inference_complete(
    orvlet_inference_handle handle, const char *request_json, orvlet_inference_callback callback, void *context);
/*
 * Streaming text completion. When `on_delta` is non-NULL, it runs on the handle's serial delivery
 * queue before `callback` with each allocated UTF-8 JSON chunk {"kind":"text"|"reasoning","delta":"..."}
 * (release with orvlet_inference_free_string). `callback` still runs exactly once at completion.
 */
orvlet_inference_operation orvlet_inference_complete_stream(
    orvlet_inference_handle handle, const char *request_json,
    orvlet_inference_callback on_delta, orvlet_inference_callback callback, void *context);
/* Releases every model the handle holds; the handle stays usable. */
orvlet_inference_operation orvlet_inference_unload(
    orvlet_inference_handle handle, orvlet_inference_callback callback, void *context);

/*
 * Cancels a queued or running operation and returns 1, or returns 0 when it is unknown or already
 * finished. Its callback still runs once: "cancelled", unless it had already finished.
 */
int32_t orvlet_inference_cancel(orvlet_inference_handle handle, orvlet_inference_operation operation);

/*
 * Shuts the runtime down: new work is refused, queued work reports "closed", running work is
 * cancelled ("closed" unless it had already finished), every model is released, and then `callback`
 * runs last with {"ok":true,"result":true}. Returns the close operation id, or 0 when the handle is
 * unknown or already closing. After the close callback the handle is unknown.
 */
orvlet_inference_operation orvlet_inference_close(
    orvlet_inference_handle handle, orvlet_inference_callback callback, void *context);

/* How many handles have not finished closing (for leak checks). */
uint64_t orvlet_inference_live_handles(void);

/* Frees a string passed to a callback or returned through error_json. NULL is ignored. */
void orvlet_inference_free_string(char *value);

#ifdef __cplusplus
}
#endif

#endif /* ORVLET_INFERENCE_FFI_H */
