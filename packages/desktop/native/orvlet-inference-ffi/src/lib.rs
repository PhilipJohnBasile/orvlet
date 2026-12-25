// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

//! Safe async Rust access to the Orvlet in-process inference library, C ABI version 1
//! (specs/orvlet-engine-ffi-v153-row1220.md).
//!
//! The native C ABI library owns inference and model memory. This crate loads that library into
//! the current process; it does not spawn a helper executable, open HTTP, download models, or run
//! returned tool calls. Dropping an operation's future cancels the operation.

use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use libloading::Library;
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

/// The C ABI version this crate was written for.
pub const ABI_VERSION: u32 = 1;

type Callback = unsafe extern "C" fn(*mut c_void, u64, *mut c_char);
type AbiVersion = unsafe extern "C" fn() -> u32;
type Create = unsafe extern "C" fn(u32, *const c_char, *mut *mut c_char) -> u64;
type Models = unsafe extern "C" fn(u64, i32, Option<Callback>, *mut c_void) -> u64;
type Load = unsafe extern "C" fn(u64, *const c_char, Option<Callback>, *mut c_void) -> u64;
type Complete = unsafe extern "C" fn(u64, *const c_char, Option<Callback>, *mut c_void) -> u64;
type CompleteStream = unsafe extern "C" fn(u64, *const c_char, Option<Callback>, Option<Callback>, *mut c_void) -> u64;
type Unload = unsafe extern "C" fn(u64, Option<Callback>, *mut c_void) -> u64;
type Cancel = unsafe extern "C" fn(u64, u64) -> i32;
type Close = unsafe extern "C" fn(u64, Option<Callback>, *mut c_void) -> u64;
type LiveHandles = unsafe extern "C" fn() -> u64;
type FreeString = unsafe extern "C" fn(*mut c_char);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Configuration {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models_directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_directory: Option<String>,
    pub idle_unload_seconds: u32,
    pub prompt_reuse: bool,
}

impl Default for Configuration {
    fn default() -> Self {
        Self {
            models_directory: None,
            home_directory: None,
            state_directory: None,
            idle_unload_seconds: 900,
            prompt_reuse: true,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub name: String,
    pub format: String,
    pub kind: String,
    pub readiness: String,
    pub capabilities: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub role: Role,
    pub content: String,
}

/// A function tool offered to the model in a completion request.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(rename = "parametersJSON", default = "default_tool_parameters_json")]
    pub parameters_json: String,
    #[serde(default)]
    pub strict: bool,
}

fn default_tool_parameters_json() -> String {
    "{}".into()
}

impl ToolDefinition {
    pub fn new(name: impl Into<String>, description: impl Into<String>, parameters_json: impl Into<String>, strict: bool) -> Self {
        Self {
            name: name.into(),
            description: description.into(),
            parameters_json: parameters_json.into(),
            strict,
        }
    }
}

/// One tool call parsed from a model's answer (never executed by the inference runtime).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// One alternative token candidate with its log-probability.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogprobAlternative {
    pub token: String,
    pub logprob: f64,
}

/// One generated token's log-probability and optional top alternatives.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenLogprob {
    pub token: String,
    pub logprob: f64,
    #[serde(default)]
    pub top: Vec<LogprobAlternative>,
}

/// Kind of a streamed delta chunk emitted by `Engine::complete_stream`.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StreamDeltaKind {
    Text,
    Reasoning,
}

/// One streamed text or reasoning chunk emitted by `Engine::complete_stream`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StreamDelta {
    pub kind: StreamDeltaKind,
    pub delta: String,
}

/// Sampling, structured-output, tool-calling, and logprob options for a completion request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CompleteOptions {
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub stop: Option<Vec<String>>,
    pub seed: Option<u64>,
    pub response_schema: Option<String>,
    pub tools: Option<Vec<ToolDefinition>>,
    pub top_logprobs: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    pub text: String,
    pub prompt_tokens: u64,
    pub output_tokens: u64,
    pub finish_reason: String,
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logprobs: Option<Vec<TokenLogprob>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Error {
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for Error {}

fn error(code: &str, message: impl Into<String>) -> Error {
    Error { code: code.into(), message: message.into() }
}

struct CallbackContext {
    sender: oneshot::Sender<Result<Vec<u8>, Error>>,
    free_string: FreeString,
}

unsafe extern "C" fn receive_response(context: *mut c_void, _operation: u64, response_json: *mut c_char) {
    if context.is_null() {
        return;
    }
    // The native library calls each accepted callback exactly once. Reclaiming the box here also
    // handles a Rust future that was dropped (and its operation cancelled) before completion.
    let context = unsafe { Box::from_raw(context.cast::<CallbackContext>()) };
    let response = if response_json.is_null() {
        Err(error("empty_response", "The native inference library returned no response."))
    } else {
        let bytes = unsafe { CStr::from_ptr(response_json) }.to_bytes().to_vec();
        unsafe { (context.free_string)(response_json) };
        Ok(bytes)
    };
    let _ = context.sender.send(response);
}

struct StreamCallbackContext {
    sender: oneshot::Sender<Result<Vec<u8>, Error>>,
    on_delta: Box<dyn FnMut(StreamDelta) + Send>,
    free_string: FreeString,
}

unsafe extern "C" fn receive_delta(context: *mut c_void, _operation: u64, delta_json: *mut c_char) {
    if context.is_null() {
        return;
    }
    // Deltas run on the handle's serial delivery queue strictly before `receive_stream_response`.
    let context = unsafe { &mut *context.cast::<StreamCallbackContext>() };
    if delta_json.is_null() {
        return;
    }
    let bytes = unsafe { CStr::from_ptr(delta_json) }.to_bytes().to_vec();
    unsafe { (context.free_string)(delta_json) };
    if let Ok(delta) = serde_json::from_slice::<StreamDelta>(&bytes) {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            (context.on_delta)(delta);
        }));
    }
}

unsafe extern "C" fn receive_stream_response(context: *mut c_void, _operation: u64, response_json: *mut c_char) {
    if context.is_null() {
        return;
    }
    // Final callback runs once after all delta callbacks on the handle's serial queue.
    let context = unsafe { Box::from_raw(context.cast::<StreamCallbackContext>()) };
    let response = if response_json.is_null() {
        Err(error("empty_response", "The native inference library returned no response."))
    } else {
        let bytes = unsafe { CStr::from_ptr(response_json) }.to_bytes().to_vec();
        unsafe { (context.free_string)(response_json) };
        Ok(bytes)
    };
    let _ = context.sender.send(response);
}

#[derive(Clone, Copy)]
struct NativeApi {
    create: Create,
    models: Models,
    load: Load,
    complete: Complete,
    complete_stream: CompleteStream,
    unload: Unload,
    cancel: Cancel,
    close: Close,
    live_handles: LiveHandles,
    free_string: FreeString,
}

struct Inner {
    // The library stays loaded while any handle or callback context can reach it.
    _library: Arc<Library>,
    api: NativeApi,
    handle: u64,
    closed: std::sync::atomic::AtomicBool,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if !self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            // Not closed explicitly: shut the runtime down in the background. The callback frees its
            // context; nobody waits for it.
            let (sender, _receiver) = oneshot::channel();
            let context = Box::into_raw(Box::new(CallbackContext { sender, free_string: self.api.free_string })).cast::<c_void>();
            if unsafe { (self.api.close)(self.handle, Some(receive_response), context) } == 0 {
                unsafe { drop(Box::from_raw(context.cast::<CallbackContext>())) };
            }
        }
    }
}

/// Cancels the native operation when the awaiting future is dropped before it completes.
struct CancelOnDrop {
    cancel: Cancel,
    handle: u64,
    operation: u64,
    armed: bool,
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if self.armed {
            unsafe { (self.cancel)(self.handle, self.operation) };
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompleteRequestPayload {
    model: String,
    messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    top_p: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stop: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_schema: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<Vec<ToolDefinition>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    top_logprobs: Option<u32>,
}

fn validate_model_id(model: &str) -> Result<CString, Error> {
    if model.is_empty() || model.len() > 2048 || model.contains('\0') {
        return Err(error("invalid_input", "model must be a non-empty identifier of at most 2048 bytes."));
    }
    CString::new(model).map_err(|_| error("invalid_input", "model must be a non-empty identifier of at most 2048 bytes."))
}

fn build_complete_request(model: String, messages: Vec<Message>, options: CompleteOptions) -> Result<CString, Error> {
    let _ = validate_model_id(&model)?;
    let message_bytes = messages.iter().try_fold(0usize, |total, message| total.checked_add(message.content.len()));
    if messages.is_empty() || messages.len() > 4096 || message_bytes.is_none_or(|bytes| bytes > 1_048_576) {
        return Err(error("invalid_input", "messages must contain 1 to 4096 items and at most 1 MiB of text."));
    }
    if options.max_tokens.is_some_and(|value| !(1..=65_536).contains(&value)) {
        return Err(error("invalid_input", "maxTokens must be from 1 to 65536."));
    }
    if options.temperature.is_some_and(|value| !value.is_finite() || !(0.0..=2.0).contains(&value)) {
        return Err(error("invalid_input", "temperature must be a finite value from 0 to 2."));
    }
    if options.top_p.is_some_and(|value| !value.is_finite() || value <= 0.0 || value > 1.0) {
        return Err(error("invalid_input", "topP must be a finite value in (0, 1]."));
    }
    if options.top_logprobs.is_some_and(|value| value > 20) {
        return Err(error("invalid_input", "topLogprobs must be from 0 to 20."));
    }
    if let Some(ref stop) = options.stop
        && (stop.len() > 16 || stop.iter().any(|item| item.is_empty() || item.len() > 1024))
    {
        return Err(error("invalid_input", "stop may contain at most 16 non-empty strings up to 1024 UTF-8 bytes each."));
    }
    if let Some(ref schema) = options.response_schema
        && (schema.trim().is_empty() || schema.len() > 65_536)
    {
        return Err(error("invalid_input", "responseSchema must be a non-empty JSON Schema of at most 64 KiB."));
    }
    if let Some(ref tools) = options.tools {
        if tools.len() > 64 {
            return Err(error("invalid_input", "At most 64 tools may be supplied in one request."));
        }
        for tool in tools {
            if tool.name.is_empty() || tool.name.len() > 128 || tool.name.contains('\0') {
                return Err(error("invalid_input", "Each tool must have a non-empty name of at most 128 bytes."));
            }
            if tool.description.len() > 4096 || tool.parameters_json.len() > 65_536 {
                return Err(error("invalid_input", "Tool description or parametersJSON exceeds size bounds."));
            }
        }
    }
    let payload = CompleteRequestPayload {
        model,
        messages,
        max_tokens: options.max_tokens,
        temperature: options.temperature,
        top_p: options.top_p,
        stop: options.stop,
        seed: options.seed,
        response_schema: options.response_schema,
        tools: options.tools,
        top_logprobs: options.top_logprobs,
    };
    let encoded = serde_json::to_vec(&payload).map_err(json_error)?;
    if encoded.len() > 1_048_576 {
        return Err(error("invalid_input", "The completion request JSON exceeds 1 MiB."));
    }
    CString::new(encoded).map_err(|error| Error { code: "invalid_input".into(), message: error.to_string() })
}

/// A cloneable view of one native runtime handle. All clones share one model host and memory gate.
#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
}

/// Keeps each loaded native inference library resident for the lifetime of the process so async
/// close/completion callbacks returning on Swift GCD threads never race against `dlclose`.
fn load_resident_library(library_path: &Path) -> Result<Arc<Library>, Error> {
    static LOADED_LIBRARIES: OnceLock<Mutex<HashMap<PathBuf, Arc<Library>>>> = OnceLock::new();
    let cache = LOADED_LIBRARIES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(existing) = guard.get(library_path) {
        return Ok(Arc::clone(existing));
    }
    let loaded = Arc::new(unsafe { Library::new(library_path) }.map_err(|error| Error {
        code: "library_load_failed".into(),
        message: error.to_string(),
    })?);
    guard.insert(library_path.to_path_buf(), Arc::clone(&loaded));
    Ok(loaded)
}

impl Engine {
    /// Loads the native library, checks its ABI version and constructs one runtime in this process.
    pub fn new(library_path: impl AsRef<Path>, configuration: Configuration) -> Result<Self, Error> {
        let library_path = library_path.as_ref();
        if !library_path.is_absolute() {
            return Err(error("invalid_input", "library_path must be an absolute path to the Orvlet inference library."));
        }
        let library = load_resident_library(library_path)?;
        let abi_version: AbiVersion = unsafe { *library.get(b"orvlet_inference_abi_version\0").map_err(library_error)? };
        let version = unsafe { abi_version() };
        if version != ABI_VERSION {
            return Err(error("abi_mismatch", format!("The library implements inference ABI {version}; this crate needs ABI {ABI_VERSION}.")));
        }
        let api = unsafe {
            NativeApi {
                create: *library.get(b"orvlet_inference_create\0").map_err(library_error)?,
                models: *library.get(b"orvlet_inference_models\0").map_err(library_error)?,
                load: *library.get(b"orvlet_inference_load\0").map_err(library_error)?,
                complete: *library.get(b"orvlet_inference_complete\0").map_err(library_error)?,
                complete_stream: *library.get(b"orvlet_inference_complete_stream\0").map_err(library_error)?,
                unload: *library.get(b"orvlet_inference_unload\0").map_err(library_error)?,
                cancel: *library.get(b"orvlet_inference_cancel\0").map_err(library_error)?,
                close: *library.get(b"orvlet_inference_close\0").map_err(library_error)?,
                live_handles: *library.get(b"orvlet_inference_live_handles\0").map_err(library_error)?,
                free_string: *library.get(b"orvlet_inference_free_string\0").map_err(library_error)?,
            }
        };
        let configuration_json = CString::new(serde_json::to_vec(&configuration).map_err(json_error)?)
            .map_err(|error| Error { code: "invalid_configuration".into(), message: error.to_string() })?;
        let mut error_json = std::ptr::null_mut();
        let handle = unsafe { (api.create)(ABI_VERSION, configuration_json.as_ptr(), &mut error_json) };
        if handle == 0 {
            let response = take_native_string(error_json, api.free_string);
            return Err(response
                .and_then(|json| decode_response::<bool>(json.into_bytes()).err())
                .unwrap_or_else(|| error("invalid_configuration", "The native inference runtime could not be created.")));
        }
        Ok(Self {
            inner: Arc::new(Inner { _library: library, api, handle, closed: std::sync::atomic::AtomicBool::new(false) }),
        })
    }

    /// How many runtimes in this process have not finished closing.
    pub fn live_handles(&self) -> u64 {
        unsafe { (self.inner.api.live_handles)() }
    }

    /// Lists models already present in the configured local stores.
    pub async fn models(&self, refresh: bool) -> Result<Vec<Model>, Error> {
        let api = self.inner.api;
        let handle = self.inner.handle;
        decode_response(self.request(|callback, context| unsafe { (api.models)(handle, i32::from(refresh), Some(callback), context) }).await?)
    }

    /// Loads one local model through the runtime's model host and memory admission.
    pub async fn load(&self, model: &str) -> Result<(), Error> {
        let model = validate_model_id(model)?;
        let api = self.inner.api;
        let handle = self.inner.handle;
        decode_response::<bool>(self.request(|callback, context| unsafe { (api.load)(handle, model.as_ptr(), Some(callback), context) }).await?)
            .map(|_| ())
    }

    /// Generates one non-streaming text completion using the shared native model host.
    pub async fn complete(
        &self,
        model: impl Into<String>,
        messages: Vec<Message>,
        max_tokens: Option<u32>,
        temperature: Option<f64>,
    ) -> Result<Completion, Error> {
        self.complete_with_options(
            model,
            messages,
            CompleteOptions { max_tokens, temperature, ..CompleteOptions::default() },
        )
        .await
    }

    /// Generates one non-streaming text completion with full sampling, schema, tool-calling, and logprobs options.
    pub async fn complete_with_options(
        &self,
        model: impl Into<String>,
        messages: Vec<Message>,
        options: CompleteOptions,
    ) -> Result<Completion, Error> {
        let request = build_complete_request(model.into(), messages, options)?;
        let api = self.inner.api;
        let handle = self.inner.handle;
        decode_response(self.request(|callback, context| unsafe { (api.complete)(handle, request.as_ptr(), Some(callback), context) }).await?)
    }

    /// Generates one streaming text completion, invoking `on_delta` in order for each chunk before
    /// returning the final completion summary.
    pub async fn complete_stream<F>(
        &self,
        model: impl Into<String>,
        messages: Vec<Message>,
        options: CompleteOptions,
        on_delta: F,
    ) -> Result<Completion, Error>
    where
        F: FnMut(StreamDelta) + Send + 'static,
    {
        let request = build_complete_request(model.into(), messages, options)?;
        let api = self.inner.api;
        let handle = self.inner.handle;
        let (sender, receiver) = oneshot::channel();
        // The raw context lives only in this block, so the returned future stays `Send`.
        let operation = {
            let context = Box::into_raw(Box::new(StreamCallbackContext {
                sender,
                on_delta: Box::new(on_delta),
                free_string: api.free_string,
            }))
            .cast::<c_void>();
            let operation = unsafe {
                (api.complete_stream)(
                    handle,
                    request.as_ptr(),
                    Some(receive_delta),
                    Some(receive_stream_response),
                    context,
                )
            };
            if operation == 0 {
                unsafe { drop(Box::from_raw(context.cast::<StreamCallbackContext>())) };
                return Err(error("closed", "The inference runtime refused the request because it is closed or closing."));
            }
            operation
        };
        let mut guard = CancelOnDrop { cancel: api.cancel, handle, operation, armed: true };
        let response = receiver.await;
        guard.armed = false;
        let bytes = response.map_err(|_| error("callback_dropped", "The native inference callback ended without a response."))??;
        decode_response(bytes)
    }

    /// Unloads models retained by the runtime while keeping the handle reusable.
    pub async fn unload(&self) -> Result<(), Error> {
        let api = self.inner.api;
        let handle = self.inner.handle;
        decode_response::<bool>(self.request(|callback, context| unsafe { (api.unload)(handle, Some(callback), context) }).await?).map(|_| ())
    }

    /// Shuts the runtime down: pending work reports `closed`, every model is released, and this
    /// returns after the library's final callback. Later calls on any clone fail with `closed`.
    pub async fn close(&self) -> Result<(), Error> {
        if self.inner.closed.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return Ok(());
        }
        let api = self.inner.api;
        let handle = self.inner.handle;
        decode_response::<bool>(self.request(|callback, context| unsafe { (api.close)(handle, Some(callback), context) }).await?).map(|_| ())
    }

    async fn request(&self, schedule: impl FnOnce(Callback, *mut c_void) -> u64) -> Result<Vec<u8>, Error> {
        let (sender, receiver) = oneshot::channel();
        // The raw context lives only in this block, so the returned future stays `Send`.
        let operation = {
            let context = Box::into_raw(Box::new(CallbackContext { sender, free_string: self.inner.api.free_string })).cast::<c_void>();
            let operation = schedule(receive_response, context);
            if operation == 0 {
                unsafe { drop(Box::from_raw(context.cast::<CallbackContext>())) };
                return Err(error("closed", "The inference runtime refused the request because it is closed or closing."));
            }
            operation
        };
        let mut guard = CancelOnDrop { cancel: self.inner.api.cancel, handle: self.inner.handle, operation, armed: true };
        let response = receiver.await;
        guard.armed = false;
        response.map_err(|_| error("callback_dropped", "The native inference callback ended without a response."))?
    }
}

#[derive(Deserialize)]
struct NativeResponse<T> {
    ok: bool,
    result: Option<T>,
    error: Option<Error>,
}

fn decode_response<T: for<'de> Deserialize<'de>>(bytes: Vec<u8>) -> Result<T, Error> {
    let response: NativeResponse<T> = serde_json::from_slice(&bytes).map_err(json_error)?;
    if response.ok {
        response.result.ok_or_else(|| error("empty_result", "The native inference response had no result."))
    } else {
        Err(response.error.unwrap_or_else(|| error("inference_failed", "The native inference request failed.")))
    }
}

fn library_error(error: libloading::Error) -> Error {
    Error { code: "library_symbol_missing".into(), message: error.to_string() }
}

fn json_error(error: impl std::fmt::Display) -> Error {
    Error { code: "invalid_response".into(), message: error.to_string() }
}

fn take_native_string(value: *mut c_char, free_string: FreeString) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let bytes = unsafe { CStr::from_ptr(value) }.to_bytes().to_vec();
    unsafe { free_string(value) };
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configuration_matches_the_swift_json_shape() {
        let value = serde_json::to_value(Configuration::default()).unwrap();
        assert!(value.get("modelsDirectory").is_none());
        assert!(value.get("homeDirectory").is_none());
        assert!(value.get("stateDirectory").is_none());
        assert_eq!(value["idleUnloadSeconds"], 900);
        assert_eq!(value["promptReuse"], true);
    }

    #[test]
    fn request_messages_use_the_runtime_role_names() {
        let value = serde_json::to_value(Message { role: Role::Assistant, content: "hello".into() }).unwrap();
        assert_eq!(value["role"], "assistant");
        assert_eq!(value["content"], "hello");
    }

    #[test]
    fn complete_options_serialize_with_exact_c_abi_keys() {
        let request = build_complete_request(
            "qwen3-8b".into(),
            vec![Message { role: Role::User, content: "hi".into() }],
            CompleteOptions {
                max_tokens: Some(64),
                temperature: Some(0.2),
                top_p: Some(0.95),
                stop: Some(vec!["END".into()]),
                seed: Some(42),
                response_schema: Some(r#"{"type":"object"}"#.into()),
                tools: Some(vec![ToolDefinition::new("get_weather", "Weather lookup", r#"{"type":"object"}"#, true)]),
                top_logprobs: Some(3),
            },
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(request.as_bytes()).unwrap();
        assert_eq!(value["maxTokens"], 64);
        assert_eq!(value["temperature"], 0.2);
        assert_eq!(value["topP"], 0.95);
        assert_eq!(value["stop"], serde_json::json!(["END"]));
        assert_eq!(value["seed"], 42);
        assert_eq!(value["responseSchema"], r#"{"type":"object"}"#);
        assert_eq!(value["topLogprobs"], 3);
        assert_eq!(value["tools"][0]["name"], "get_weather");
        assert_eq!(value["tools"][0]["parametersJSON"], r#"{"type":"object"}"#);
        assert_eq!(value["tools"][0]["strict"], true);
    }

    #[test]
    fn completion_decodes_tool_calls_and_logprobs() {
        let bytes = br#"{"ok":true,"result":{"text":"ok","promptTokens":4,"outputTokens":1,"finishReason":"tool_calls","reasoning":null,"toolCalls":[{"id":"call_1","name":"lookup","arguments":"{\"q\":\"mac\"}"}],"logprobs":[{"token":"ok","logprob":-0.1,"top":[{"token":"ok","logprob":-0.1}]}]},"error":null}"#.to_vec();
        let completion: Completion = decode_response(bytes).unwrap();
        assert_eq!(completion.tool_calls.as_ref().unwrap().len(), 1);
        assert_eq!(completion.tool_calls.as_ref().unwrap()[0].name, "lookup");
        assert_eq!(completion.logprobs.as_ref().unwrap().len(), 1);
        assert_eq!(completion.logprobs.as_ref().unwrap()[0].top[0].token, "ok");
    }

    #[test]
    fn stream_delta_decodes_text_and_reasoning() {
        let text: StreamDelta = serde_json::from_str(r#"{"kind":"text","delta":"hello"}"#).unwrap();
        assert_eq!(text, StreamDelta { kind: StreamDeltaKind::Text, delta: "hello".into() });
        let reasoning: StreamDelta = serde_json::from_str(r#"{"kind":"reasoning","delta":"step 1"}"#).unwrap();
        assert_eq!(reasoning, StreamDelta { kind: StreamDeltaKind::Reasoning, delta: "step 1".into() });
    }

    #[test]
    fn invalid_complete_options_are_rejected_before_ffi() {
        let msg = vec![Message { role: Role::User, content: "hi".into() }];
        assert_eq!(
            build_complete_request("m".into(), msg.clone(), CompleteOptions { top_p: Some(0.0), ..Default::default() }).unwrap_err().code,
            "invalid_input"
        );
        assert_eq!(
            build_complete_request("m".into(), msg.clone(), CompleteOptions { top_logprobs: Some(21), ..Default::default() }).unwrap_err().code,
            "invalid_input"
        );
        assert_eq!(
            build_complete_request("m".into(), msg.clone(), CompleteOptions { stop: Some(vec!["".into()]), ..Default::default() }).unwrap_err().code,
            "invalid_input"
        );
        assert_eq!(
            build_complete_request("m".into(), msg, CompleteOptions { response_schema: Some("   ".into()), ..Default::default() }).unwrap_err().code,
            "invalid_input"
        );
        assert_eq!(validate_model_id("").unwrap_err().code, "invalid_input");
        assert_eq!(validate_model_id(&"m".repeat(2049)).unwrap_err().code, "invalid_input");
        assert_eq!(validate_model_id("bad\0id").unwrap_err().code, "invalid_input");
    }

    #[test]
    fn native_errors_are_not_downgraded_to_success() {
        let bytes = br#"{"ok":false,"result":null,"error":{"code":"model_not_found","message":"No such model."}}"#.to_vec();
        let error = decode_response::<bool>(bytes).unwrap_err();
        assert_eq!(error.code, "model_not_found");
        assert_eq!(error.message, "No such model.");
    }

    #[test]
    fn library_path_must_be_absolute_before_loading() {
        let error = Engine::new("relative/libOrvletInferenceFFI.dylib", Configuration::default()).err().unwrap();
        assert_eq!(error.code, "invalid_input");
    }
}
