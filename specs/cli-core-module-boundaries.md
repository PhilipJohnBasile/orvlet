# CLI core module boundaries

Core helpers split by their existing behavior and owner. A split keeps the existing public entrypoint, data and refusal criteria; leaves import shared contracts or adjacent leaves and do not import their caller. No helper adds a state owner, approval, retry, persistence or background execution path. The unchanged normal package lint/typecheck/build and affected existing behavior controls qualify each combined split.

## Media resolution

`runtime/helpers/attachment-media-resolver.ts` retains local-file dispatch, filesystem admission and local media processing. It reexports the original inline resolver from `inline-media-resolver.ts`; the same inline image/PDF/video resolution bodies and options live in that leaf. Byte limits, malformed/empty media refusals, artifact persistence, resize handling, cancellation and trace/session provenance remain unchanged. Both paths use the existing artifact owner.
