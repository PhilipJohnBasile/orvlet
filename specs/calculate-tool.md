# Calculate tool (exact arithmetic)

The built-in `Calculate` tool evaluates one arithmetic expression exactly so the model never guesses a
sum. Input: `expression` (1-1000 characters). Supported: `+ - * / % ^`, parentheses, unary minus/plus,
decimals and `e` notation. `^` is right-associative and binds tighter than unary minus (`-2^2 = -4`).
`%` is the truncated remainder. Exponents must be whole numbers with magnitude at most 10000.

Evaluation is a recursive-descent parser over BigInt rationals. There is no `eval`, `Function`, shell,
file or network access. `0.1+0.2` is exactly `0.3`. Output: `expression`, `result`, `exact: true`,
and for non-integers a reduced `fraction`. A result whose reduced denominator has only factors 2 and 5
is returned as an exact decimal; otherwise `result` is the fraction and `approximation` is a 20-digit
truncated decimal. Division or modulo by zero, fractional exponents, unsupported characters, malformed
input and results over 4000 digits fail with a `calculate_invalid:` message.

The tool is read-only, low risk, needs no approval (an explicit deny still wins), is concurrency safe
and is in the Full and Compact prompt profiles. The tool card is the generic card titled "Calculate"
showing the expression input and the result output.

Verification: node:test unit tests cover each clause. A real model call is not part of this row's tests.
