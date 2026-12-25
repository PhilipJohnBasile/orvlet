import { ProductProjectionSeeds1Methods } from "./product-projection-leaf-seeds-1.js";
import type { SessionSubagentsSeed } from "./product-projection-leaf-types.js";


export abstract class ProductProjectionSeeds2Methods extends ProductProjectionSeeds1Methods {

  /**
   * Cold recovery subagent store Testing the seeds. transcript can be seen back row, But only session
   * store can prove child has been permanent subagent_child; Therefore in candidate publisher before publication
   * Replace the whole seed manifest, The Old Version of Ghosts child not to enter UI of authority.
   */
  override seedSubagents(seed: SessionSubagentsSeed): void {
    this.reconcileSubagents = true;
    const childSessionIds = [...new Set(seed.childSessionIds)];
    const allowed = new Set(childSessionIds);
    this.invalidSubagentChildSessionIds = new Set(
      this.snapshot.rows.window.flatMap((row) =>
        row.kind === "subagent" && row.childSessionId && !allowed.has(row.childSessionId)
          ? [row.childSessionId]
          : [],
      ),
    );
    const running = seed.running.filter((item) => allowed.has(item.childSessionId));
    this.snapshot = {
      ...this.snapshot,
      subagents: {
        // not empty cold manifest Must at least be from 1 to start; renderer using 0 The distinction has not yet been established
        // Otherwise old session of stateRevision=0 will give child tab Failure synchronization is overcome permanently.
        revision: Math.max(childSessionIds.length > 0 ? 1 : 0, Math.floor(seed.revision)),
        childSessionIds,
        running,
        endedTotal: Math.max(0, childSessionIds.length - running.length),
      },
    };
  }
}
