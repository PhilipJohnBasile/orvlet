# Qwen hybrid family output-equality supplement (row2014)

Preserve the full original row2014 criterion and existing per-checkpoint load/chat/stream/tool,
speed, memory and acceptance receipts. A new raw-output supplement must use the actual production
stdio load and authenticated HTTP generation path on the present Qwen3.6 MoE checkpoint with its
own MTP head, compared with an explicit non-MTP load of that same artifact. It must not download
or modify models, overwrite retained runtimes, disable admission, or treat a plain fallback as MTP.

Use a pinned executable and all adjacent resource hashes, private disposable state and offline
flags. Request two fixed greedy prompts with thinking disabled and a cap of 160 output tokens. Disable
prompt-copy candidates only in this diagnostic so positive MTP acceptance belongs to the head.
The owner-enabled native emitted-token witness must be version1, sha256-int32le, available,
correlated to the actual response X-Request-Id, unique for that response, on the expected serial
or MTP route, and reconciled to emitted response usage. Both hash and count must match for each
plain/MTP pair, in addition to response text. A missing or ambiguous witness fails qualification.

Retain actual request bodies, responses, source counters/status, timing, model metadata/file
identity, runtime hashes, failures and owned-process cleanup. Timings from the normal serial lane
are scoped measurements, not a speedup requirement introduced into row2014. The DFlash wide
counterexample repair remains distinct: its current HTTP receipt compares text/counts, while
its shorter native corpus has retained integer-ID comparisons. Neither receipt alone certifies
all named checkpoints or full-row acceptance. Independent review must assess the complete
unchanged original criterion before promotion.
