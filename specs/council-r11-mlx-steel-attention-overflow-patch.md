# Steel attention threadgroup storage for float32 at head dimension 192

The pinned MLX Metal dispatcher and both copies of its static kernel table must select two column SIMD groups for float32 full attention with query and value head dimensions of 192. The existing kernel then stores Q in registers. Both mask types require 15,364 bytes of static threadgroup storage. Float16 and bfloat16 retain one column group at this dimension.

Training with log-sum-exp output and explicitly forced fusion can reach this specialization. Ordinary fallback selection, mask support and the existing dimension-512 NAX threshold retain their semantics.

The engine dependency preparation script owns patch application. The dispatcher has one manifest for the pristine source, the previously prepared dimension-512 source and the final digest. The upstream and generated Metal tables each have their own exact source and output hashes. Unknown source hashes fail before replacement.

CPU verification covers source preparation and static allocation accounting. GPU compilation, numerical behavior and runtime qualification require separate evidence.
