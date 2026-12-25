# Dataset decoder fixtures

These tiny binary Parquet fixtures contain fictional questions and answers authored for Orvlet.
They were generated with the locally available Apache Arrow Python 25.0.0 (Apache-2.0), not copied
from an external dataset. `mapping-{snappy,gzip,zstd}.parquet` contain the same three rows:

- `question`: `A, quoted`, `B\nmultiline`, `C café`
- `answer`: `one`, `two`, `three`

Equivalent generator: `pyarrow.table({'question': [...], 'answer': [...]})`, followed by
`pyarrow.parquet.write_table(table, path, compression=codec)` for each named codec. The tests read
actual binary data through the production decoder; they do not mock Parquet as JSON.

`mapping-int64.parquet` contains three `Question A/B/C` and `A/B/C` pairs plus an Arrow int64
`id` column with values 9007199254740993 through 9007199254740995, using Snappy compression.
It proves unmapped metadata does not invalidate useful training columns or silently become text.
