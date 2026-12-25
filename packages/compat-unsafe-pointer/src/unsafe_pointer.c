/*
 * Orvlet's own implementation of the unsafe-pointer conversions
 * (specs/release-provenance-sbom.md, "In-repo replacements"). Original code, Apache-2.0.
 *
 * The conversions are inherently unsafe: they hand out addresses of JavaScript memory and wrap
 * foreign addresses in ArrayBuffers. Callers must keep the owner of an address alive while it is
 * used, and must only wrap memory they are allowed to read.
 */
#include <node_api.h>
#include <stdint.h>

#define NAPI_CALL(env, call)                       \
  do {                                             \
    napi_status status = (call);                   \
    if (status != napi_ok) {                       \
      const napi_extended_error_info *info = NULL; \
      napi_get_last_error_info((env), &info);      \
      if (info && info->error_message) {           \
        napi_throw_error((env), NULL, info->error_message); \
      } else {                                     \
        napi_throw_error((env), NULL, "node-api call failed"); \
      }                                            \
      return NULL;                                 \
    }                                              \
  } while (0)

/* The first byte of an ArrayBuffer, TypedArray or DataView, with its byte length. */
static int buffer_bytes(napi_env env, napi_value value, void **data, size_t *length) {
  bool is_typedarray = false;
  if (napi_is_typedarray(env, value, &is_typedarray) == napi_ok && is_typedarray) {
    napi_typedarray_type type;
    size_t elements = 0;
    void *bytes = NULL;
    napi_value buffer = NULL;
    size_t offset = 0;
    if (napi_get_typedarray_info(env, value, &type, &elements, &bytes, &buffer, &offset) != napi_ok) {
      return 0;
    }
    size_t width = 1;
    switch (type) {
      case napi_int8_array:
      case napi_uint8_array:
      case napi_uint8_clamped_array: width = 1; break;
      case napi_int16_array:
      case napi_uint16_array: width = 2; break;
      case napi_int32_array:
      case napi_uint32_array:
      case napi_float32_array: width = 4; break;
      case napi_float64_array:
      case napi_bigint64_array:
      case napi_biguint64_array: width = 8; break;
      default: return 0;
    }
    *data = bytes;
    *length = elements * width;
    return 1;
  }
  bool is_dataview = false;
  if (napi_is_dataview(env, value, &is_dataview) == napi_ok && is_dataview) {
    size_t byte_length = 0;
    void *bytes = NULL;
    napi_value buffer = NULL;
    size_t offset = 0;
    if (napi_get_dataview_info(env, value, &byte_length, &bytes, &buffer, &offset) != napi_ok) {
      return 0;
    }
    *data = bytes;
    *length = byte_length;
    return 1;
  }
  bool is_arraybuffer = false;
  if (napi_is_arraybuffer(env, value, &is_arraybuffer) == napi_ok && is_arraybuffer) {
    void *bytes = NULL;
    size_t byte_length = 0;
    if (napi_get_arraybuffer_info(env, value, &bytes, &byte_length) != napi_ok) {
      return 0;
    }
    *data = bytes;
    *length = byte_length;
    return 1;
  }
  return 0;
}

static int64_t pointer_argument(napi_env env, napi_value value) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok) {
    return -1;
  }
  if (type == napi_bigint) {
    uint64_t address = 0;
    bool lossless = false;
    if (napi_get_value_bigint_uint64(env, value, &address, &lossless) != napi_ok || !lossless) {
      return -1;
    }
    return (int64_t)address;
  }
  double address = 0;
  if (napi_get_value_double(env, value, &address) != napi_ok) {
    return -1;
  }
  if (!(address >= 0)) {
    return -1;
  }
  return (int64_t)address;
}

static void noop_finalize(napi_env env, void *data, void *hint) {
  (void)env;
  (void)data;
  (void)hint;
}

static napi_value unsafe_pointer_of(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  NAPI_CALL(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "unsafePointerOf needs one ArrayBuffer, TypedArray or DataView");
    return NULL;
  }
  void *data = NULL;
  size_t length = 0;
  if (!buffer_bytes(env, argv[0], &data, &length)) {
    napi_throw_type_error(env, NULL, "unsafePointerOf needs one ArrayBuffer, TypedArray or DataView");
    return NULL;
  }
  napi_value out = NULL;
  NAPI_CALL(env, napi_create_double(env, (double)(uintptr_t)data, &out));
  return out;
}

static napi_value unsafe_bigint_pointer_of(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t argc = 1;
  NAPI_CALL(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "unsafeBigIntPointerOf needs one ArrayBuffer, TypedArray or DataView");
    return NULL;
  }
  void *data = NULL;
  size_t length = 0;
  if (!buffer_bytes(env, argv[0], &data, &length)) {
    napi_throw_type_error(env, NULL, "unsafeBigIntPointerOf needs one ArrayBuffer, TypedArray or DataView");
    return NULL;
  }
  napi_value out = NULL;
  NAPI_CALL(env, napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)data, &out));
  return out;
}

static napi_value unsafe_array_buffer_at(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t argc = 3;
  NAPI_CALL(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "unsafeArrayBufferAt(pointer, offset, byteLength) needs a pointer");
    return NULL;
  }
  int64_t address = pointer_argument(env, argv[0]);
  if (address < 0) {
    napi_throw_type_error(env, NULL, "unsafeArrayBufferAt needs a non-negative pointer");
    return NULL;
  }
  double offset = 0;
  if (argc >= 2) {
    napi_valuetype offset_type;
    NAPI_CALL(env, napi_typeof(env, argv[1], &offset_type));
    if (offset_type == napi_number) {
      NAPI_CALL(env, napi_get_value_double(env, argv[1], &offset));
    }
  }
  double byte_length = 0;
  if (argc >= 3) {
    NAPI_CALL(env, napi_get_value_double(env, argv[2], &byte_length));
  }
  if (!(offset >= 0) || !(byte_length > 0)) {
    napi_throw_range_error(env, NULL, "unsafeArrayBufferAt needs offset >= 0 and byteLength > 0");
    return NULL;
  }
  void *target = (void *)(uintptr_t)(address + (int64_t)offset);
  napi_value out = NULL;
  NAPI_CALL(env, napi_create_external_arraybuffer(env, target, (size_t)byte_length, noop_finalize, NULL, &out));
  return out;
}

static napi_value unsafe_count_non_null_bytes(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  size_t argc = 2;
  NAPI_CALL(env, napi_get_cb_info(env, info, &argc, argv, NULL, NULL));
  if (argc < 2) {
    napi_throw_type_error(env, NULL, "unsafeCountNonNullBytes needs a pointer and a byte limit");
    return NULL;
  }
  int64_t address = pointer_argument(env, argv[0]);
  if (address < 0) {
    napi_throw_type_error(env, NULL, "unsafeCountNonNullBytes needs a non-negative pointer");
    return NULL;
  }
  double max_bytes;
  NAPI_CALL(env, napi_get_value_double(env, argv[1], &max_bytes));
  if (max_bytes != -1 &&
      (!(max_bytes >= 0 && max_bytes <= 9007199254740991.0) || (double)(size_t)max_bytes != max_bytes)) {
    napi_throw_range_error(env, NULL, "The byte limit must be a non-negative safe integer or -1");
    return NULL;
  }
  if (address == 0 && max_bytes != 0) {
    napi_throw_range_error(env, NULL, "Cannot read a null pointer");
    return NULL;
  }
  const unsigned char *bytes = (const unsigned char *)(uintptr_t)address;
  /* The -1 sentinel requires a null-terminated string. Never look behind a zero-length view. */
  const size_t limit = max_bytes == -1 ? SIZE_MAX : (size_t)max_bytes;
  size_t counted = 0;
  while (counted < limit && bytes[counted] != 0) counted++;
  napi_value out = NULL;
  NAPI_CALL(env, napi_create_double(env, counted == limit ? -1.0 : (double)counted, &out));
  return out;
}

static napi_value init(napi_env env, napi_value exports) {
  static const napi_property_descriptor properties[] = {
    {"unsafePointerOf", NULL, unsafe_pointer_of, NULL, NULL, NULL, napi_default, NULL},
    {"unsafeBigIntPointerOf", NULL, unsafe_bigint_pointer_of, NULL, NULL, NULL, napi_default, NULL},
    {"unsafeArrayBufferAt", NULL, unsafe_array_buffer_at, NULL, NULL, NULL, napi_default, NULL},
    {"unsafeCountNonNullBytes", NULL, unsafe_count_non_null_bytes, NULL, NULL, NULL, napi_default, NULL},
  };
  NAPI_CALL(env, napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
