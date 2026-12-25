# Native T5 adapter notices and provenance

This adapter contains modified portions and algorithm translations from the Apache-2.0 sources below. The two selected model checkpoints retain their own model-card terms; no model weights, Python interpreter, Rust runtime, or copied third-party package binary is redistributed by this change. This notice does not assert support for untested models.

The copied source references were inspected locally. Sources and licenses are pinned separately. Source hash identity establishes the inspected input, not an assertion that a current remote branch is identical. Cached crate git revisions come from each package's `.cargo_vcs_info.json`.

Transformers original notices retained in source and the complete notice bundle:

```
Copyright 2018 Mesh TensorFlow authors, T5 Authors and HuggingFace Inc. team.
Copyright 2020, The T5 Authors and HuggingFace Inc.
Copyright 2020 The Google AI Language Team Authors, Facebook AI Research authors and The HuggingFace Inc. team.
Copyright (c) 2020, NVIDIA CORPORATION.  All rights reserved.
```

`spm_precompiled` 0.1.4 identifies Nicolas Patry as its author. The inspected Rust algorithm source has no additional copyright header; its full Apache-2.0 LICENSE is preserved. Hugging Face tokenizers 0.22.2 similarly carries the full Apache-2.0 LICENSE. No NOTICE file was present in either inspected crate package. The absence statement is limited to these exact inspected distributions.

Modified by Orvlet: native Swift/MLX execution and geometry admission; original tied/untied trained head binding; bounded deterministic generation; cancellation; exact tokenizer character-map parsing; native Unigram and Metaspace processing; malformed-input errors. The original F32 component bound and exact token fixtures are unchanged. Earlier candidate use of the public Swift tokenizer was removed because it approximates Precompiled normalization and uses different lexical-score precision. It contributes no copied source to these new tokenizer files.

## Inspected source files

| Source | Version or revision | SHA-256 |
| --- | --- | --- |
| [modeling_t5.py](https://github.com/huggingface/transformers/blob/v4.53.3/src/transformers/models/t5/modeling_t5.py) | Transformers 4.53.3 | `56f9a381cf359c0fb258536f5bc2a35177f000e3e6b9339a99bc07e5197059b0` |
| [configuration_t5.py](https://github.com/huggingface/transformers/blob/v4.53.3/src/transformers/models/t5/configuration_t5.py) | Transformers 4.53.3 | `d5f5dc74cd7f4b0023570028da9ca25a8c57ba867a99e25aa88e9bb543c7f9b5` |
| [utils.py](https://github.com/huggingface/transformers/blob/v4.53.3/src/transformers/generation/utils.py) | Transformers 4.53.3 | `d81c40d6be84bfba3c3b242ca9dfe0c03c7380e544fcdf76bfb0259cfba7a0f6` |
| [lib.rs](https://github.com/huggingface/spm_precompiled/blob/effe52a6d6f5d8312b1d096ab712cf4cc20b59b6/src/lib.rs) | spm_precompiled 0.1.4 | `ede2accfcb75390fd0bad3ab091b4c8a9467e18024e270d79c38bb434d88d454` |
| [precompiled.rs](https://github.com/huggingface/tokenizers/blob/6573f2c56172bac56f211e77934be3215adef2c2/tokenizers/src/normalizers/precompiled.rs) | tokenizers 0.22.2 | `d1c837b9b9e61a3255a54f1e98580e54a96765bcb02711a14aef82a80648c26f` |
| [model.rs](https://github.com/huggingface/tokenizers/blob/6573f2c56172bac56f211e77934be3215adef2c2/tokenizers/src/models/unigram/model.rs) | tokenizers 0.22.2 | `85593fb96dfac2710ae0bdb84b767c2605a105f6f9b59f30547aa8bce5059a9a` |
| [metaspace.rs](https://github.com/huggingface/tokenizers/blob/6573f2c56172bac56f211e77934be3215adef2c2/tokenizers/src/pre_tokenizers/metaspace.rs) | tokenizers 0.22.2 | `0048101657d3d0ab8d6280be30c4ac72d0ee1f00eb2a4ddad9ae45c6f424735b` |

## Retained complete licenses

- transformers: original LICENSE SHA-256 `77fd4710def9ec3c0f6225800e0235f15a425abd4a8b03559127fcd782612049`; retained notice bundle [89e6aa572a421bb841bb4c097fb7f1706263081970b13b36785c652a96210a87.txt](upstream/89e6aa572a421bb841bb4c097fb7f1706263081970b13b36785c652a96210a87.txt), bundle SHA-256 `89e6aa572a421bb841bb4c097fb7f1706263081970b13b36785c652a96210a87`.
- spm: original LICENSE SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`; retained notice bundle [c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4.txt](upstream/c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4.txt), bundle SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`.
- tokenizers: original LICENSE SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`; retained notice bundle [c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4.txt](upstream/c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4.txt), bundle SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`.

The Transformers bundle starts with the verbatim copyright/license headers from modeling_t5.py, configuration_t5.py and generation/utils.py, followed by the byte-identical wheel LICENSE. The other two bundles are the byte-identical original LICENSE files. Existing repository licenses continue to apply to unrelated code.
