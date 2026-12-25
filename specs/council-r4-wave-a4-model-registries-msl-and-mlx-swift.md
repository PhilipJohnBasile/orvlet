---
id: council-r4-wave-a4-model-registries-msl-and-mlx-swift
type: module-design
status: active
title: Wave A4 model admission and shader source checks
references:
  - standalone-desktop
---

# Wave A4 model admission and shader source checks

The shared package owns stateless CPU preflight for rows 3340, 3343, 3347, 3350, 3352, 3399 and 3405. Callers supply local metadata and tensor names. A family name alone cannot authorize execution. The native engine retains ownership of graph construction, memory allocation and execution. This change introduces no persistent state or migration.

LLM inputs must provide consistent attention geometry, family-specific config and tensor namespaces. Vision contracts bind the encoder, projector, placeholder and bounded image geometry. Backbone contracts bind input geometry to a task and output schema. Audio profiles constrain delivery mode, codec, sample rate, duration and resident memory. Video planning accounts for compressed frames including the initial frame, both spatial axes, latent buffers and transformer storage before comparing with available UMA.

Shader auditing accepts a restricted literal MSL subset. It checks each kernel independently, counts reservations and static threadgroup storage, and refuses syntax whose resource usage it cannot establish. Runtime synchronization checks dependency versions, model descriptors, embedding routes and target/drafter alignment before dispatch.

Acceptance here covers CPU metadata and source validation. The ledger's native decoders, processor parity, real checkpoint loads, Metal compiler acceptance, measured peak memory and generation remain separate runtime gates.
