// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

//! The Rust binding against the real library and a real local model. Runs only when
//! `ORVLET_INFERENCE_LIBRARY` names the built `libOrvletInferenceFFI.dylib` (with `mlx.metallib`
//! beside it) and `ORVLET_ENGINE_TEST_MODEL_HOME` names a home whose Hugging Face cache holds
//! `mlx-community/Qwen3-0.6B-4bit`; otherwise it prints that it skipped.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use orvlet_inference_ffi::{CompleteOptions, Configuration, Engine, Message, Role, StreamDelta, ToolDefinition};

#[test]
fn real_model_loads_completes_cancels_on_drop_and_closes() {
    let Ok(library) = std::env::var("ORVLET_INFERENCE_LIBRARY") else {
        eprintln!("skipped: set ORVLET_INFERENCE_LIBRARY and ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_ENGINE_TEST_MODELS_DIR");
        return;
    };
    let models_dir = std::env::var("ORVLET_ENGINE_TEST_MODELS_DIR").ok();
    let home = std::env::var("ORVLET_ENGINE_TEST_MODEL_HOME").ok();
    if models_dir.is_none() && home.is_none() {
        eprintln!("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME or ORVLET_ENGINE_TEST_MODELS_DIR");
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
    runtime.block_on(async {
        let engine = Engine::new(
            &library,
            Configuration {
                models_directory: models_dir,
                home_directory: home,
                idle_unload_seconds: 0,
                prompt_reuse: false,
                ..Configuration::default()
            },
        )
        .expect("create");
        let models = engine.models(true).await.expect("models");
        let model = models
            .iter()
            .find(|entry| entry.id.contains("Qwen3-0.6B"))
            .expect("Qwen3-0.6B on disk")
            .id
            .clone();
        engine.load(&model).await.expect("load");

        // 1. Streaming + structured JSON schema + top_logprobs
        let schema = r#"{"type":"object","properties":{"status":{"type":"string"}},"required":["status"],"additionalProperties":false}"#;
        let streamed: Arc<Mutex<Vec<StreamDelta>>> = Arc::new(Mutex::new(Vec::new()));
        let streamed_cb = Arc::clone(&streamed);
        let structured = engine
            .complete_stream(
                model.clone(),
                vec![Message { role: Role::User, content: "Return JSON {\"status\":\"ready\"}.".into() }],
                CompleteOptions {
                    max_tokens: Some(32),
                    temperature: Some(0.0),
                    response_schema: Some(schema.into()),
                    top_logprobs: Some(2),
                    ..CompleteOptions::default()
                },
                move |delta| {
                    streamed_cb.lock().unwrap().push(delta);
                },
            )
            .await
            .expect("complete_stream");
        assert!(!structured.text.is_empty());
        assert!((1..=32).contains(&structured.output_tokens), "{structured:?}");
        assert!(structured.prompt_tokens > 0);
        assert!(!streamed.lock().unwrap().is_empty(), "expected streaming deltas");
        let parsed: serde_json::Value = serde_json::from_str(&structured.text).expect("valid schema JSON");
        assert!(parsed.get("status").and_then(|v| v.as_str()).is_some(), "missing status field: {parsed}");
        let logprobs = structured.logprobs.as_ref().expect("expected token logprobs");
        assert!(!logprobs.is_empty());
        assert_eq!(logprobs[0].top.len(), 2);

        // 2. Tools option accepted end-to-end
        let tool_reply = engine
            .complete_with_options(
                model.clone(),
                vec![Message { role: Role::User, content: "Call get_status with host='local'.".into() }],
                CompleteOptions {
                    max_tokens: Some(32),
                    temperature: Some(0.0),
                    tools: Some(vec![ToolDefinition {
                        name: "get_status".into(),
                        description: "Check host status".into(),
                        parameters_json: r#"{"type":"object","properties":{"host":{"type":"string"}},"required":["host"]}"#.into(),
                        strict: true,
                    }]),
                    ..CompleteOptions::default()
                },
            )
            .await
            .expect("complete_with_options(tools)");
        assert!(tool_reply.output_tokens > 0);

        // 3. Dropping the future cancels the long generation, so the next request is served promptly.
        let quick = vec![Message { role: Role::User, content: "Reply with the single word: ready".into() }];
        let slow = vec![Message { role: Role::User, content: "Count from 1 to 3000, one number per line.".into() }];
        let started = Instant::now();
        let dropped = tokio::time::timeout(Duration::from_millis(150), engine.complete(model.clone(), slow, Some(6000), Some(0.0))).await;
        assert!(dropped.is_err(), "the long generation finished before the timeout");
        let next = engine.complete(model.clone(), quick, Some(16), Some(0.0)).await.expect("complete after cancel");
        assert!(!next.text.is_empty());
        assert!(started.elapsed() < Duration::from_secs(10), "cancellation did not stop the generation: {:?}", started.elapsed());

        engine.unload().await.expect("unload");
        engine.close().await.expect("close");
        assert_eq!(engine.live_handles(), 0);
        let refused = engine.models(false).await.expect_err("closed runtime");
        assert_eq!(refused.code, "closed");
        println!(
            "rust binding: streamed {} deltas ({:?}), logprobs={}, then cancel-on-drop and close in {:?}",
            streamed.lock().unwrap().len(),
            structured.text,
            logprobs.len(),
            started.elapsed()
        );
    });
}
