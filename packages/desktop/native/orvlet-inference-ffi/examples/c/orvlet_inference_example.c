/* SPDX-License-Identifier: Apache-2.0 */
/* Copyright 2026 Orvlet contributors. */
/*
 * A standalone external client of the Orvlet in-process inference library
 * (specs/orvlet-engine-ffi-v153-row1220.md). It loads the library with dlopen, checks the ABI, and
 * exercises load, query, cancel, concurrent callers, shutdown with work in flight and release
 * against a real local model, printing one JSON line per check and a summary.
 *
 *   clang -std=c11 -Wall -Wextra -Werror -I <sdk>/include orvlet_inference_example.c -o example
 *   ./example <absolute path to libOrvletInferenceFFI.dylib> <home with the model> <model id prefix>
 *
 * Exit status 0 means every check passed.
 */
#include <dlfcn.h>
#include <errno.h>
#include <mach/mach.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "orvlet_inference_ffi.h"

typedef uint32_t (*abi_version_fn)(void);
typedef orvlet_inference_handle (*create_fn)(uint32_t, const char *, char **);
typedef orvlet_inference_operation (*models_fn)(orvlet_inference_handle, int32_t, orvlet_inference_callback, void *);
typedef orvlet_inference_operation (*load_fn)(orvlet_inference_handle, const char *, orvlet_inference_callback, void *);
typedef orvlet_inference_operation (*complete_fn)(orvlet_inference_handle, const char *, orvlet_inference_callback, void *);
typedef orvlet_inference_operation (*complete_stream_fn)(
  orvlet_inference_handle, const char *, orvlet_inference_callback, orvlet_inference_callback, void *);
typedef orvlet_inference_operation (*unload_fn)(orvlet_inference_handle, orvlet_inference_callback, void *);
typedef int32_t (*cancel_fn)(orvlet_inference_handle, orvlet_inference_operation);
typedef orvlet_inference_operation (*close_fn)(orvlet_inference_handle, orvlet_inference_callback, void *);
typedef uint64_t (*live_fn)(void);
typedef void (*free_fn)(char *);

static struct {
  abi_version_fn abi_version;
  create_fn create;
  models_fn models;
  load_fn load;
  complete_fn complete;
  complete_stream_fn complete_stream;
  unload_fn unload;
  cancel_fn cancel;
  close_fn close;
  live_fn live_handles;
  free_fn free_string;
} api;

/* ---------- callback collection ---------- */

#define MAX_EVENTS 512
typedef struct {
  uint64_t operation;
  char *json;
  struct timespec at;
} event_t;

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static event_t events[MAX_EVENTS];
static int event_count = 0;
static int stream_delta_count = 0;

static void on_delta(void *context, orvlet_inference_operation operation, char *json) {
  (void)context;
  (void)operation;
  if (json) {
    pthread_mutex_lock(&lock);
    stream_delta_count++;
    pthread_mutex_unlock(&lock);
    api.free_string(json);
  }
}

static void on_response(void *context, orvlet_inference_operation operation, char *json) {
  (void)context;
  char *copy = strdup(json ? json : "");
  api.free_string(json);
  pthread_mutex_lock(&lock);
  if (event_count < MAX_EVENTS) {
    events[event_count].operation = operation;
    events[event_count].json = copy;
    clock_gettime(CLOCK_MONOTONIC, &events[event_count].at);
    event_count++;
  } else {
    free(copy);
  }
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
}

static double seconds_since(const struct timespec *start) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (double)(now.tv_sec - start->tv_sec) + (double)(now.tv_nsec - start->tv_nsec) / 1e9;
}

/* Returns the index of the operation's event, waiting up to `timeout` seconds, or -1. */
static int wait_for(uint64_t operation, double timeout) {
  struct timespec start;
  clock_gettime(CLOCK_MONOTONIC, &start);
  pthread_mutex_lock(&lock);
  for (;;) {
    for (int i = 0; i < event_count; i++) {
      if (events[i].operation == operation) {
        pthread_mutex_unlock(&lock);
        return i;
      }
    }
    if (seconds_since(&start) > timeout) break;
    struct timespec deadline;
    clock_gettime(CLOCK_REALTIME, &deadline);
    deadline.tv_nsec += 20 * 1000 * 1000;
    if (deadline.tv_nsec >= 1000000000L) { deadline.tv_sec += 1; deadline.tv_nsec -= 1000000000L; }
    pthread_cond_timedwait(&changed, &lock, &deadline);
  }
  pthread_mutex_unlock(&lock);
  return -1;
}

static int callbacks_for(uint64_t operation) {
  int count = 0;
  pthread_mutex_lock(&lock);
  for (int i = 0; i < event_count; i++) count += events[i].operation == operation;
  pthread_mutex_unlock(&lock);
  return count;
}

static const char *json_of(int index) { return index >= 0 ? events[index].json : ""; }
static int is_ok(int index) { return index >= 0 && strstr(events[index].json, "\"ok\":true") != NULL; }
static int has_code(int index, const char *code) {
  char needle[96];
  snprintf(needle, sizeof needle, "\"code\":\"%s\"", code);
  return index >= 0 && strstr(events[index].json, needle) != NULL;
}

/* Extracts a non-negative integer field `"name":123` from a JSON text, or -1. */
static long json_int(const char *json, const char *name) {
  char needle[64];
  snprintf(needle, sizeof needle, "\"%s\":", name);
  const char *found = strstr(json, needle);
  if (!found) return -1;
  return strtol(found + strlen(needle), NULL, 10);
}

/* ---------- reporting ---------- */

static int failures = 0;
static int checks = 0;

static void check(int passed, const char *name, const char *format, ...) {
  char detail[1024] = "";
  if (format) {
    va_list arguments;
    va_start(arguments, format);
    vsnprintf(detail, sizeof detail, format, arguments);
    va_end(arguments);
  }
  for (char *c = detail; *c; c++) if (*c == '"' || *c == '\\' || *c == '\n') *c = '\'';
  printf("{\"check\":\"%s\",\"ok\":%s,\"detail\":\"%s\"}\n", name, passed ? "true" : "false", detail);
  fflush(stdout);
  checks++;
  if (!passed) failures++;
}

/* ---------- process facts ---------- */

static uint64_t footprint(void) {
  task_vm_info_data_t info;
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
  return info.phys_footprint;
}

/* Counts this process's IPv4/IPv6 sockets (a listener or a network connection would be one). */
static int inet_sockets(void) {
  int count = 0;
  for (int fd = 0; fd < 4096; fd++) {
    struct stat status;
    if (fstat(fd, &status) != 0 || !S_ISSOCK(status.st_mode)) continue;
    struct sockaddr_storage address;
    socklen_t length = sizeof address;
    if (getsockname(fd, (struct sockaddr *)&address, &length) != 0) continue;
    if (address.ss_family == AF_INET || address.ss_family == AF_INET6) count++;
  }
  return count;
}

/* No response may carry anything shaped like an Orvlet key, token or bearer header. */
static int looks_like_credential(const char *json) {
  if (strstr(json, "orvlet-key-") || strstr(json, "orvlet-agent-") || strstr(json, "Bearer")) return 1;
  int run = 0;
  for (const char *c = json; *c; c++) {
    int hex = (*c >= '0' && *c <= '9') || (*c >= 'a' && *c <= 'f');
    run = hex ? run + 1 : 0;
    if (run >= 64) return 1;
  }
  return 0;
}

/* ---------- concurrent callers ---------- */

typedef struct {
  orvlet_inference_handle handle;
  const char *request;
  orvlet_inference_operation operations[2];
} caller_t;

static void *caller(void *argument) {
  caller_t *work = argument;
  for (int i = 0; i < 2; i++) work->operations[i] = api.complete(work->handle, work->request, on_response, NULL);
  return NULL;
}

static void *load_symbol(void *library, const char *name) {
  void *symbol = dlsym(library, name);
  if (!symbol) {
    fprintf(stderr, "missing symbol %s\n", name);
    exit(3);
  }
  return symbol;
}

int main(int argc, char **argv) {
  if (argc != 4 || argv[1][0] != '/' || argv[2][0] != '/') {
    fprintf(stderr, "usage: %s <absolute library path> <absolute model home> <model id prefix>\n", argv[0]);
    return 2;
  }
  const int sockets_before = inet_sockets();
  void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!library) {
    fprintf(stderr, "dlopen failed: %s\n", dlerror());
    return 3;
  }
  api.abi_version = (abi_version_fn)load_symbol(library, "orvlet_inference_abi_version");
  api.create = (create_fn)load_symbol(library, "orvlet_inference_create");
  api.models = (models_fn)load_symbol(library, "orvlet_inference_models");
  api.load = (load_fn)load_symbol(library, "orvlet_inference_load");
  api.complete = (complete_fn)load_symbol(library, "orvlet_inference_complete");
  api.complete_stream = (complete_stream_fn)load_symbol(library, "orvlet_inference_complete_stream");
  api.unload = (unload_fn)load_symbol(library, "orvlet_inference_unload");
  api.cancel = (cancel_fn)load_symbol(library, "orvlet_inference_cancel");
  api.close = (close_fn)load_symbol(library, "orvlet_inference_close");
  api.live_handles = (live_fn)load_symbol(library, "orvlet_inference_live_handles");
  api.free_string = (free_fn)load_symbol(library, "orvlet_inference_free_string");

  const uint64_t footprint_start = footprint();
  check(api.abi_version() == ORVLET_INFERENCE_ABI_VERSION, "abi_version", "library %u header %u", api.abi_version(), ORVLET_INFERENCE_ABI_VERSION);

  char configuration[2048];
  snprintf(configuration, sizeof configuration, "{\"homeDirectory\":\"%s\",\"idleUnloadSeconds\":0,\"promptReuse\":false}", argv[2]);

  char *error = NULL;
  orvlet_inference_handle refused = api.create(ORVLET_INFERENCE_ABI_VERSION + 1, configuration, &error);
  check(refused == 0 && error && strstr(error, "\"abi_mismatch\""), "abi_mismatch_refused", "%s", error ? error : "no error");
  api.free_string(error);
  error = NULL;
  check(api.live_handles() == 0, "abi_mismatch_creates_nothing", "live %llu", (unsigned long long)api.live_handles());

  refused = api.create(ORVLET_INFERENCE_ABI_VERSION, "{\"homeDirectory\":\"/tmp\",\"apiKey\":\"x\"}", &error);
  check(refused == 0 && error && strstr(error, "\"invalid_input\""), "unknown_configuration_field_refused", "%s", error ? error : "");
  api.free_string(error);
  error = NULL;

  orvlet_inference_handle handle = api.create(ORVLET_INFERENCE_ABI_VERSION, configuration, &error);
  check(handle != 0 && error == NULL, "create", "handle %llu", (unsigned long long)handle);
  api.free_string(error);
  if (!handle) return 1;

  /* Discover the model. */
  orvlet_inference_operation operation = api.models(handle, 1, on_response, NULL);
  int index = wait_for(operation, 60);
  char model[512] = "";
  const char *listing = json_of(index);
  char prefix[600];
  snprintf(prefix, sizeof prefix, "\"id\":\"%s", argv[3]);
  const char *found = strstr(listing, prefix);
  if (found) {
    found += strlen("\"id\":\"");
    size_t length = strcspn(found, "\"");
    if (length < sizeof model) { memcpy(model, found, length); model[length] = 0; }
  }
  check(is_ok(index) && model[0] != 0, "models_lists_local_model", "%s", model);
  check(strstr(listing, argv[2]) == NULL, "models_do_not_expose_paths", NULL);
  if (!model[0]) return 1;

  /* Load and query. */
  operation = api.load(handle, model, on_response, NULL);
  index = wait_for(operation, 300);
  check(is_ok(index), "load", "%s", json_of(index));

  char quick[1024], slow[1024];
  snprintf(quick, sizeof quick,
    "{\"model\":\"%s\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with the single word: ready\"}],\"maxTokens\":16,\"temperature\":0}", model);
  snprintf(slow, sizeof slow,
    "{\"model\":\"%s\",\"messages\":[{\"role\":\"user\",\"content\":\"Count from 1 to 3000, one number per line.\"}],\"maxTokens\":6000,\"temperature\":0}", model);
  operation = api.complete(handle, quick, on_response, NULL);
  index = wait_for(operation, 120);
  long output = json_int(json_of(index), "outputTokens"), prompt = json_int(json_of(index), "promptTokens");
  check(is_ok(index) && output >= 1 && output <= 16 && prompt >= 1 && strstr(json_of(index), "\"text\":\"\"") == NULL,
    "complete", "%s", json_of(index));

  /* Streaming completion with deltas. */
  pthread_mutex_lock(&lock);
  stream_delta_count = 0;
  pthread_mutex_unlock(&lock);
  operation = api.complete_stream(handle, quick, on_delta, on_response, NULL);
  index = wait_for(operation, 120);
  pthread_mutex_lock(&lock);
  int received_deltas = stream_delta_count;
  pthread_mutex_unlock(&lock);
  check(is_ok(index) && received_deltas >= 1, "complete_stream", "%d deltas: %s", received_deltas, json_of(index));
  const uint64_t footprint_loaded = footprint();

  /* Cancel a queued and a running completion. */
  orvlet_inference_operation running = api.complete(handle, slow, on_response, NULL);
  orvlet_inference_operation queued = api.complete(handle, quick, on_response, NULL);
  usleep(150 * 1000);
  check(api.cancel(handle, queued) == 1, "cancel_queued_accepted", NULL);
  struct timespec cancel_started;
  clock_gettime(CLOCK_MONOTONIC, &cancel_started);
  check(api.cancel(handle, running) == 1, "cancel_running_accepted", NULL);
  int queued_index = wait_for(queued, 30), running_index = wait_for(running, 30);
  double cancel_seconds = running_index >= 0 ? (double)(events[running_index].at.tv_sec - cancel_started.tv_sec) +
    (double)(events[running_index].at.tv_nsec - cancel_started.tv_nsec) / 1e9 : -1;
  check(has_code(queued_index, "cancelled"), "cancel_queued_reports_cancelled", "%s", json_of(queued_index));
  check(has_code(running_index, "cancelled") && cancel_seconds >= 0 && cancel_seconds < 3, "cancel_running_stops_generation",
    "%.3f s: %s", cancel_seconds, json_of(running_index));
  check(api.cancel(handle, running) == 0, "cancel_finished_is_refused", NULL);
  operation = api.complete(handle, quick, on_response, NULL);
  index = wait_for(operation, 120);
  check(is_ok(index), "serves_after_cancel", "%s", json_of(index));

  /* Concurrent callers on one handle. */
  caller_t callers[4];
  pthread_t threads[4];
  for (int i = 0; i < 4; i++) {
    callers[i].handle = handle;
    callers[i].request = quick;
    pthread_create(&threads[i], NULL, caller, &callers[i]);
  }
  for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
  int concurrent_ok = 1;
  for (int i = 0; i < 4; i++) {
    for (int j = 0; j < 2; j++) {
      orvlet_inference_operation id = callers[i].operations[j];
      int at = wait_for(id, 300);
      concurrent_ok &= id != 0 && is_ok(at);
      for (int k = 0; k < 4; k++) for (int l = 0; l < 2; l++) if ((k != i || l != j) && callers[k].operations[l] == id) concurrent_ok = 0;
    }
  }
  check(concurrent_ok, "concurrent_callers_one_handle", "8 completions from 4 threads");

  /* Stale handles and unknown operations are refused. */
  check(api.models(handle + 1000, 0, on_response, NULL) == 0, "stale_handle_refused", NULL);
  check(api.cancel(handle, 999999999ULL) == 0, "unknown_operation_refused", NULL);
  check(api.complete(handle, quick, NULL, NULL) == 0, "null_callback_refused", NULL);
  operation = api.complete(handle, "{\"model\":1}", on_response, NULL);
  check(has_code(wait_for(operation, 30), "invalid_input"), "malformed_request_fails_safely", NULL);

  /* Shutdown with work in flight. */
  orvlet_inference_operation in_flight = api.complete(handle, slow, on_response, NULL);
  orvlet_inference_operation waiting = api.complete(handle, quick, on_response, NULL);
  usleep(150 * 1000);
  orvlet_inference_operation closing = api.close(handle, on_response, NULL);
  check(closing != 0, "close_accepted", NULL);
  check(api.close(handle, on_response, NULL) == 0, "second_close_refused", NULL);
  check(api.complete(handle, quick, on_response, NULL) == 0, "closing_handle_refuses_work", NULL);
  int in_flight_index = wait_for(in_flight, 30), waiting_index = wait_for(waiting, 30), close_index = wait_for(closing, 60);
  check(has_code(in_flight_index, "closed"), "close_cancels_running_work", "%s", json_of(in_flight_index));
  check(has_code(waiting_index, "closed"), "close_cancels_queued_work", "%s", json_of(waiting_index));
  check(is_ok(close_index) && close_index > in_flight_index && close_index > waiting_index, "close_callback_last", NULL);
  check(api.models(handle, 0, on_response, NULL) == 0, "closed_handle_is_unknown", NULL);
  check(api.live_handles() == 0, "no_live_handles_after_close", "live %llu", (unsigned long long)api.live_handles());
  sleep(1);
  const uint64_t footprint_closed = footprint();
  /*
   * Reported, not asserted: phys_footprint is dominated by allocations unrelated to the model and
   * does not track MLX's buffers. The Swift C-ABI test asserts the release with MLX's own counters.
   */
  printf("{\"info\":\"footprint\",\"startMiB\":%llu,\"afterFirstCompletionMiB\":%llu,\"closedMiB\":%llu}\n",
    (unsigned long long)(footprint_start >> 20), (unsigned long long)(footprint_loaded >> 20), (unsigned long long)(footprint_closed >> 20));

  /* Two independent runtimes serve at the same time. */
  orvlet_inference_handle first = api.create(ORVLET_INFERENCE_ABI_VERSION, configuration, NULL);
  orvlet_inference_handle second = api.create(ORVLET_INFERENCE_ABI_VERSION, configuration, NULL);
  check(first != 0 && second != 0 && first != second && first != handle && second != handle && api.live_handles() == 2,
    "two_handles_are_distinct_and_new", "%llu %llu", (unsigned long long)first, (unsigned long long)second);
  int loads_ok = is_ok(wait_for(api.load(first, model, on_response, NULL), 300)) &&
    is_ok(wait_for(api.load(second, model, on_response, NULL), 300));
  caller_t pair[2] = {{.handle = first, .request = quick}, {.handle = second, .request = quick}};
  pthread_t pair_threads[2];
  for (int i = 0; i < 2; i++) pthread_create(&pair_threads[i], NULL, caller, &pair[i]);
  for (int i = 0; i < 2; i++) pthread_join(pair_threads[i], NULL);
  int pair_ok = loads_ok;
  for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) pair_ok &= is_ok(wait_for(pair[i].operations[j], 300));
  check(pair_ok, "two_handles_serve_concurrently", NULL);
  orvlet_inference_operation close_first = api.close(first, on_response, NULL);
  orvlet_inference_operation close_second = api.close(second, on_response, NULL);
  check(is_ok(wait_for(close_first, 60)) && is_ok(wait_for(close_second, 60)) && api.live_handles() == 0,
    "all_handles_released", "live %llu", (unsigned long long)api.live_handles());

  /* Exactly once, no credentials, no network. */
  usleep(300 * 1000);
  int exactly_once = 1, credential = 0;
  pthread_mutex_lock(&lock);
  int total = event_count;
  pthread_mutex_unlock(&lock);
  for (int i = 0; i < total; i++) {
    exactly_once &= callbacks_for(events[i].operation) == 1;
    credential |= looks_like_credential(events[i].json);
  }
  check(exactly_once, "every_callback_exactly_once", "%d callbacks", total);
  check(!credential, "no_credential_shaped_text", NULL);
  const int sockets_after = inet_sockets();
  check(sockets_after == sockets_before && sockets_after == 0, "no_network_sockets", "before %d after %d", sockets_before, sockets_after);

  printf("{\"summary\":true,\"ok\":%s,\"checks\":%d,\"failures\":%d,\"model\":\"%s\",\"footprintMiB\":{\"start\":%llu,\"loaded\":%llu,\"closed\":%llu}}\n",
    failures == 0 ? "true" : "false", checks, failures, model, (unsigned long long)(footprint_start >> 20),
    (unsigned long long)(footprint_loaded >> 20), (unsigned long long)(footprint_closed >> 20));
  return failures == 0 ? 0 : 1;
}
