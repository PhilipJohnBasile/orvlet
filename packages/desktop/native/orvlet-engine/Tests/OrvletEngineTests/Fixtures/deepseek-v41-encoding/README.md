Golden inputs and outputs for the Swift port DeepSeekV41Encoding.swift.
- test_input_1/2 and their outputs are copied from deepseek-ai/DeepSeek-V4.1-Flash encoding/tests (MIT, Copyright (c) 2023 DeepSeek; see LICENSE).
- test_input_3/4 are English re-authorings of the upstream cases (the upstream ones are Chinese conversations, which this repo does not keep); their outputs were produced by the upstream encoding.py.
- In every output file the two special-token characters are written as @BAR@ (fullwidth vertical line) and @SP@ (lower one eighth block); in input JSON they are \\u escapes. Tests restore them. The upstream vision case 5 is not kept (Han text); the image refusal is tested inline.
