import type { OrvletAutomation, OrvletAutomationCreateParams } from "@orvlet/shared";
import type { AutomationRepo } from "./automationRepo.js";
import { AutomationService } from "./automationService.js";

/**
 * The Host's AutomationService: after every automation it stores (create is the single creation path
 * for scheduled, one-shot, idle-time and event-trigger automations) it calls onCreated, which tells
 * Main the scheduler is needed (specs/scheduled-tasks.md, "When the scheduler process starts").
 */
export class NotifyingAutomationService extends AutomationService {
  constructor(repo: AutomationRepo, private readonly onCreated?: () => void) {
    super(repo);
  }

  override async create(params: OrvletAutomationCreateParams): Promise<OrvletAutomation> {
    const automation = await super.create(params);
    this.onCreated?.();
    return automation;
  }
}
