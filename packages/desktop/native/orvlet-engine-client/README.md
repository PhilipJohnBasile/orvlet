# Orvlet Engine client for isolated tools

A small typed Swift client, and a stdio command-line caller, for sending one bounded text request
from an isolated tool on this Mac to the user's own Orvlet Engine. The behavior contract is
`specs/orvlet-engine-client-row-1193.md`.

## Dependencies and license

- License: Apache-2.0 (Orvlet's own code).
- Package dependencies: none. The library and tool use only the Swift standard library and Apple's
  Foundation from the macOS SDK (macOS 14 or later). No third-party code is compiled in.
- Network: only the configured loopback Orvlet Engine API-key gateway. No telemetry, no retries, no
  hosted fallback.

## Prepare Orvlet

1. In Orvlet, open **Settings → Model library → Engine → API keys**, turn on a fixed port and create a
   named key with the **inference** scope. Orvlet shows the key once; keep it in your own secure
   storage.
2. Load a chat model in Orvlet. The client cannot load, replace or unload models.

## Library

Add the package by path and link the `OrvletEngineClient` product:

```swift
import OrvletEngineClient

let client = OrvletEngineClient(configuration: try .init(
  endpoint: URL(string: "http://127.0.0.1:18123/v1")!,
  apiKey: keyFromYourKeychain,
  model: "mlx-community/Qwen3-0.6B-4bit"))
let answer = try await client.complete(.init(
  messages: [.init(role: .user, content: "Summarize this log line: …")],
  temperature: 0,
  budget: .init(maxOutputTokens: 128, deadline: .seconds(60))))
print(answer.text, answer.usage.completionTokens)
```

`Examples/MinimalTool` is a complete minimal tool built this way.

## Stdio caller

Build with `swift build -c release --product orvlet-engine-client`, then:

```sh
printf '%s\n' '{"endpoint":"http://127.0.0.1:18123/v1","apiKey":"orvlet-key-…","model":"mlx-community/Qwen3-0.6B-4bit","messages":[{"role":"user","content":"Hello"}],"maxOutputTokens":64}' \
  | .build/release/orvlet-engine-client
```

It prints one JSON line, `{"ok":true,"result":{"text",…,"usage":{…}}}` or
`{"ok":false,"error":{"code","message"}}`, and exits 0, 1 (request failed), 2 (invalid input) or
130 (cancelled). It stops and cancels the request when the program that started it exits, or on
SIGINT, SIGTERM and SIGHUP. Keep the key out of command lines and the environment: pass it on
standard input as shown, from your own secure storage.
