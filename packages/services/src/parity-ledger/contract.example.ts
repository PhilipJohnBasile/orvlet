// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { IParityLedgerService, ParityLedgerSnapshot } from "./contract.js";

export async function initializeProjectLedger(
  service: IParityLedgerService,
  workspacePath: string,
  projectName: string,
): Promise<ParityLedgerSnapshot> {
  return service.createLedger({
    workspace: { workspacePath },
    projectName,
    templateId: "competitive-parity",
  });
}
