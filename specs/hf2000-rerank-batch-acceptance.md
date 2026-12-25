# Exact original BERT reranker batch gates

These development-only tools extend the existing rank-two native reranker evidence
to frozen ranks 749, 64 and 186. They never ship with Orvlet, download models,
execute repository code, accept a license, modify original assets or change a
ledger status. The exact frozen repository and revision remain authoritative.

The reference command resolves a requested rank from the frozen coverage file and
reads explicitly supplied local assets. It loads the original complete dense
`BertForSequenceClassification` through public Transformers with remote code
disabled, eager CPU float32 evaluation and no missing, mismatched or initialized
task-head weights. Every safetensors tensor is compared with the loaded original
state; an original absolute-position buffer is validated separately and retained.
The original tokenizer supplies full, untruncated query/document token IDs and
segment IDs. All consumed files are hashed before and after evaluation.

The original single-logit activation is Identity or Sigmoid. Missing activation
uses the existing CrossEncoder Sigmoid convention; an unsupported declaration is
an error. Raw original logits and effective scores are retained separately.
The fixed score tolerance remains 0.001. Reference identity, score mapping and
native score ordering must not be inferred from the first returned document.

Deterministic reference cases include relevant/irrelevant alternatives, duplicate
documents for stable ties, Unicode, empty strings, exactly 64 documents and an
exact complete-position-window pair. Gold relevance examples are useful behavior
fixtures, not a broad benchmark or a final task-accuracy claim.

The verifier uses the existing authenticated loopback Engine transport and native
reranking endpoint. The engine, request registry and governor remain the sole
owners of execution, admission, cancellation and memory. The verifier checks all
scores against their original document index, original activation, stable sorted
order, complete usage and requested document inclusion. It exercises top_n,
64-document admission, invalid shapes/counts/token windows, unload and complete
post-unload replay. It admits legacy rank-two references whose absent activation
field means the previously recorded Identity/raw-logit scoring; new references
must state activation explicitly and preserve exact rank/revision metadata.
The legacy receipt did not include original artifact hashes; this omission is
reported explicitly and cannot qualify new references. New references bind all
four required model/tokenizer files and any accompanying original data files.
The maximum-documents case has `appCase: false`: its complete results are verified
through the native API while installed-app fixtures report that UI omission.

A cancellation probe sends an explicitly correlated full-window request through
the existing registry, then waits for a positive registered cancellation
acknowledgement and HTTP 499. A request that finishes before cancellation is an
unqualified probe, not a passing cancellation test. Its outcome remains visible.
Post-cancellation replay must match the complete original reference again.

Every terminal successful request, refusal, cancellation and unload checks that
the process governor has no retained reservation. The explicit offline option
blocks external networking for the verifier and helper descendants and records a
negative external-connect probe; only loopback is allowed. Existing output
receipts are never replaced, and private bearer tokens are redacted from errors.

Model-free tests mutate exact frozen identity, single-logit configuration,
activation, document indices, numeric scores, ties and result shapes. They do not
establish model loading, actual GPU execution, performance, installed-app/native
picker/restart behavior, concurrent model lifecycle or final checkpoint acceptance.
Those remain separate per-checkpoint gates. Python and Transformers remain
development reference tools; packaged inference stays native.
