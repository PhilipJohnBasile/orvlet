// The TypeScript compiler this package already uses for workflow analysis, shared with other
// packages (the routine recorder's literal classifier, specs/routines.md) so the CLI bundle holds
// one copy of it.
import ts from "typescript";

export default ts;
