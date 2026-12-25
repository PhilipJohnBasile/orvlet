# Upstage Solar family support (row 2984)

Row 2984: Orvlet runs Upstage's open Solar models (the owner's list names Solar Pro 4). A model too large for this
Mac gets an honest fit verdict naming the largest variant that fits.

## Solar Pro 4 weights are not public (checked 2026-11-02)

- The `upstage` organization on Hugging Face publishes no Solar Pro 4 weight repository. Its model list holds
  `upstage/solar-pro4-tokenizer` and nothing else for Pro 4 (the tokenizer carries no weights).
- `https://huggingface.co/upstage/Solar-Pro4` answers HTTP 401, the same answer a nonexistent repository gives, so no
  public or gated weight page exists to accept.

There is therefore no checkpoint to load, and no size to quote for Solar Pro 4 itself. The row stays Partial until
Upstage releases weights.

## The separate public Solar family

| Repository | Size | Fit on this 128 GB Mac |
|---|---|---|
| `upstage/Solar-Open-100B` | 100B | fits at 4-bit (`mlx-lm` ships a `solar_open` model) |
| `upstage/Solar-Open2-250B` | 250B | does not fit in bf16; only low-bit quants would |
| `upstage/SOLAR-10.7B-v1.0` | 10.7B | fits at any precision |
| `upstage/solar-pro-preview-instruct` | 22B | fits at 4-bit |

Solar Open is a different family from Solar Pro 4 and is not named by this row; none of these checkpoints is on the
local drive, so none was run.

## Local inventory (external drive, 2026-11-02)

No Solar checkpoint of any kind is on `$ORVLET_LOCAL_MODELS_DIR` or in the Hugging Face cache. Nothing was
downloaded.

## Verdict

Partial: the named model (Solar Pro 4) has no public weights. The exact missing artifact is Upstage's Solar Pro 4
weight release; the tokenizer alone (`upstage/solar-pro4-tokenizer`, 6 files, licence `upstage-solar-license`) is
public.
