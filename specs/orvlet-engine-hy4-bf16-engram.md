<!-- SPDX-License-Identifier: Apache-2.0 -->
# Hy4-Flash BF16 Engram admission (row 3333)

A reader owns a read-only descriptor for a local safetensors shard. In the little-endian length-prefixed JSON header, the requested zero-based physical layer maps to model.layers.N.engram_layer.multi_head_embedding.embedding.weight with optional language_model prefix. Exactly one spelling must exist. Match BF16 and the configured [rows,width], a contiguous two-byte-per-element interval inside the file and no overlap with other tensors. Cap header and row allocations. Read only the selected row with positional I/O. Decode little-endian BF16 by preserving its upper 16 IEEE-754 bits. Reject malformed geometry, short reads and invalid row IDs. The worker running local storage operations owns I/O.

Price 196,000 through 262,144 tokens using ModelFit's bounded-window, full-history and fixed-state cache cost plus resident target and draft weights, decoded hot rows, and packed plus decoded in-flight staging. The SSD payload stays on disk. Reject overflow or totals above the warm budget. Caller-supplied resident bytes include all remaining runtime overhead.

Lightning multi-token drafts require a matching Hy4 oQ4e target identity, tokenizer identity, hidden/vocabulary geometry, admitted sidecar tensor schema and target verification before commit. Draft weights are charged even on cache hits. This CPU contract precedes model-loader registration and 200K hardware qualification.
