# Kiro CLI external agent (original row3111)

Review repairs: the configured `kiro` binding identifies the adapter independently of optional
extension advertisement. An absent or empty `_meta.kiro` never enables generic compaction;
individual methods still require advertisement. Task-mode controls hide Plan when reported
task permission modes exclude it, and clear a retained Plan draft through the existing draft
command before the next send. Native Kiro Agent selection remains independent.

Original criterion: Add Kiro to the Coding agents catalog (kiro-cli over ACP) with its Agent selector, account models and reasoning levels, Supervised/Full access mapping, mid-turn steering and /compact; no sign-in is performed by Orvlet.

## Ownership and production path

The existing catalog resolves `kiro-cli acp --agent-engine=v3` through the production external-agent factory. The task runtime owns the binding, native session identity, CommandInbox admission, persisted input and permission broker. The ACP connection owns wire state. UI consumes existing task commands, option projections and capability descriptions through services and platform contracts. There is no Kiro credential or session-file reader.

The existing Agent picker selects Kiro. Its reported mode/config options supply the Kiro agent selector, account models and reasoning controls. Only current advertised values may be sent; model changes replace dependent reasoning choices, including an empty option set. No model or entitlement catalog is synthesized.

## Negotiated operations

Read optional methods only from `agentCapabilities._meta.kiro.extensionMethods`, validated as a bounded list of strings. `_session/steer` enables text-only in-turn guide delivery; `_kiro/session/compact` routes the existing idle compaction command to Kiro. Missing methods stay unavailable. Ordinary ACP keeps its existing compaction extension. A Kiro server without the compact extension must never receive an invented slash prompt or the generic compaction method.

Steering enters the existing runtime admission and pending-input owner, with hooks, turn identity and permission constraints intact. It is dispatched only to the currently active native session. Ordinary queue input remains queued. Images and restricted-tool inputs cannot use text steering. Dispatch is persisted before the wire call, as for model guides; rejected or uncertain delivery raises a visible command failure and is never automatically resent. A successful acknowledgement means queued at Kiro, not proof of model consumption. Cancellation and stale connections refuse steering. No second accepted queue is introduced. Undispatched guides fall back to the existing ordinary queue when the native turn ends. Explicit options discovery publishes the negotiated AI capability view before the first prompt, so the composer can constrain access controls without a model call.

When the user opts into task-mode approvals, Supervised retains the existing approval broker and Full access selects only an offered one-time allow. Kiro's advertised Autopilot option is set off/on respectively before the prompt; no option is invented when absent. The reported `approvals.taskModes` contract limits the composer menu and its mode-cycle shortcut to the adapter mapping (`build` = Supervised, `yolo` = Full access). Unsupported permission modes must fail closed. Without the opt-in Orvlet retains interactive approvals and does not change Autopilot. Agent mode and permission mode are distinct.

## Limitations and migration

The retained 2.37.1 handshake reported `loadSession: false` and image false. Preserve that evidence. Newer public documentation describes optional support, but only the running server's standard advertisement enables either. A server that cannot load starts a fresh session with the existing visible fallback; an image-unsupported server rejects images. No native session files, owner credentials or sign-in sessions are copied. Sign-in remains user-owned.

## Upstream authority and verification

Official references: https://kiro.dev/docs/cli/v3/acp-migration/ and https://kiro.dev/docs/acp/ . Public CLI runtime responses supply exact option values and optional method availability. Fixture tests prove source behavior only. A real authenticated app turn, permissions, steering and compaction require separate retained Electron/provider evidence; configuration or a signed-out handshake does not qualify them.
