---
id: council-r6-seat2-implementation-reviews-sharding
type: implementation-spec
status: active
title: Sharded storage for parity implementation reviews
references:
  - standalone-desktop
tags:
  - parity-ledger
  - pure-cpu
---

# Implementation review storage

The ledger data library owns the ordered implementation review array. Store whole audits in consecutive UTF-8 JSON arrays under implementation-reviews/part-001.json and subsequent numbered files. Pack up to 8,000,000 bytes including delimiters and reject an individual audit that cannot fit. Keep every field, record and audit in original order. Compare the migrated array with the original before removing the legacy file.

Readers accept the single JSON file in legacy fixtures. A sharded layout requires a complete contiguous sequence matching its manifest. Missing or invalid parts fail the read. Writers replace the sequence or append to its tail, then publish sizes and SHA-256 fingerprints in the manifest. The browser loads parts in manifest order and refreshes the logical array when its parts change. All verification uses CPU only.
