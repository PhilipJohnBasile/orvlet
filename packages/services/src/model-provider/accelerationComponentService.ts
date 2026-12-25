/**
 * Browser-safe service facade for model acceleration component lifecycle orchestration
 * (specs/acceleration-component-provenance-row3250.md). Delegates all persistence and file mutations
 * to the single Main owner via `AccelerationComponentPort` while validating every request and
 * enriching target-model compatibility projections.
 */
import {
  ACCELERATION_COMPONENT_CATALOG,
  accelerationComponentChannelRequestSchema,
  accelerationComponentConsentRequestSchema,
  accelerationComponentIdRequestSchema,
  accelerationComponentInstallRequestSchema,
  accelerationComponentSelectRequestSchema,
  evaluateAccelerationCompatibility,
  findAccelerationComponentCatalogEntry,
  type AccelerationComponentChannelRequest,
  type AccelerationComponentConsentRequest,
  type AccelerationComponentHealthCheck,
  type AccelerationComponentIdRequest,
  type AccelerationComponentInstallPreview,
  type AccelerationComponentInstallRequest,
  type AccelerationComponentSelectRequest,
  type AccelerationComponentsStatus,
  type AccelerationTargetModelSummary,
} from "@orvlet/shared/acceleration-components";

export interface AccelerationComponentPort {
  getStatus(): Promise<AccelerationComponentsStatus>;
  recordConsent(request: AccelerationComponentConsentRequest): Promise<AccelerationComponentsStatus>;
  setChannel(request: AccelerationComponentChannelRequest): Promise<AccelerationComponentsStatus>;
  preview(request: AccelerationComponentInstallRequest): Promise<AccelerationComponentInstallPreview>;
  install(request: AccelerationComponentInstallRequest): Promise<AccelerationComponentsStatus>;
  select(request: AccelerationComponentSelectRequest): Promise<AccelerationComponentsStatus>;
  rollback(request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus>;
  remove(request: AccelerationComponentIdRequest): Promise<AccelerationComponentsStatus>;
  inspectHealth(request: AccelerationComponentIdRequest): Promise<AccelerationComponentHealthCheck>;
}

export interface AccelerationComponentService extends AccelerationComponentPort {
  /** Re-evaluates compatibility badges against a specific list of installed/loaded target models. */
  enrichWithModels(
    status: AccelerationComponentsStatus,
    context: {
      readonly platform: string;
      readonly arch: string;
      readonly installedModels: readonly AccelerationTargetModelSummary[];
      readonly loadedModelId?: string;
    },
  ): AccelerationComponentsStatus;
}

export function createAccelerationComponentService(
  port?: AccelerationComponentPort,
): AccelerationComponentService {
  const unavailable = () =>
    Promise.reject(new Error("Acceleration component management is available only in the Orvlet desktop app."));
  return {
    getStatus: () => (port ? port.getStatus() : unavailable()),
    recordConsent: (raw) => {
      const request = accelerationComponentConsentRequestSchema.parse(raw);
      return port ? port.recordConsent(request) : unavailable();
    },
    setChannel: (raw) => {
      const request = accelerationComponentChannelRequestSchema.parse(raw);
      return port ? port.setChannel(request) : unavailable();
    },
    preview: (raw) => {
      const request = accelerationComponentInstallRequestSchema.parse(raw);
      return port ? port.preview(request) : unavailable();
    },
    install: (raw) => {
      const request = accelerationComponentInstallRequestSchema.parse(raw);
      return port ? port.install(request) : unavailable();
    },
    select: (raw) => {
      const request = accelerationComponentSelectRequestSchema.parse(raw);
      return port ? port.select(request) : unavailable();
    },
    rollback: (raw) => {
      const request = accelerationComponentIdRequestSchema.parse(raw);
      return port ? port.rollback(request) : unavailable();
    },
    remove: (raw) => {
      const request = accelerationComponentIdRequestSchema.parse(raw);
      return port ? port.remove(request) : unavailable();
    },
    inspectHealth: (raw) => {
      const request = accelerationComponentIdRequestSchema.parse(raw);
      return port ? port.inspectHealth(request) : unavailable();
    },
    enrichWithModels(status, context) {
      return {
        ...status,
        components: status.components.map((component) => {
          const entry = findAccelerationComponentCatalogEntry(
            component.id,
            ACCELERATION_COMPONENT_CATALOG,
          );
          return {
            ...component,
            compatibility: evaluateAccelerationCompatibility(entry, context),
          };
        }),
      };
    },
  };
}
