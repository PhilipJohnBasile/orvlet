import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { Badge } from "@/components/ui/badge.js";
import { licenseLabel } from "./modelLibraryShared.js";

const labels = { dspark: "DSpark", dflash2: "DFlash 2", eagle3: "EAGLE-3", "native-mtp": "Native MTP" };

function humanSelectionRoute(field: string): string {
  if (field === "mtpDepth") return "Native MTP depth";
  return field;
}

/** Compact inline badge(s) for resting catalog rows without dumping multi-line diagnostics. */
export function AccelerationBadges({ model }: { model: OrvletEngineModel }) {
  if (!model.accelerationComponents?.length) return null;
  return (
    <>
      {model.accelerationComponents.map((component) => (
        <span
          key={`${component.storage}:${component.kind}`}
          className="inline-flex items-center gap-1.5 text-ui-sm font-normal text-foreground-subtle"
          title={`${labels[component.kind]} — ${component.storage === "embedded" ? "Embedded target capability" : "Installed package declaration"}`}
        >
          <span aria-hidden="true">·</span>
          <span>{labels[component.kind]}</span>
        </span>
      ))}
    </>
  );
}

/** A projection of native installed metadata; never an admission decision or a second inventory. */
export function AccelerationComponentInfo({
  model,
  hideDuplicateLicense = false,
}: {
  model: OrvletEngineModel;
  hideDuplicateLicense?: boolean;
}) {
  if (!model.accelerationComponents?.length) return null;
  const modelLicense = model.license ? licenseLabel(model.license) : null;
  return (
    <div className="space-y-1.5 text-ui-sm text-foreground-subtle" data-testid="acceleration-component-info">
      {model.accelerationComponents.map((component) => {
        const componentLicense = component.license ? licenseLabel(component.license) : "unknown";
        const showLicense = !hideDuplicateLicense || !modelLicense || componentLicense !== modelLicense;
        return (
          <div key={`${component.storage}:${component.kind}`} className="space-y-0.5">
            <p className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">{labels[component.kind]}</Badge>
              <span>
                {component.storage === "embedded" ? "Embedded target capability" : "Installed package declaration"}
                {" · "}Loadable: unverified · Correct: unverified · Faster: unverified.
              </span>
            </p>
            <p>
              Decoding route: {humanSelectionRoute(component.selectionField)}
               · Revision: {component.revision ?? "unknown"}
              {showLicense ? ` · License: ${componentLicense}` : ""}.
            </p>
            <p>
              {model.deletable !== true ? "Externally managed; Orvlet preserves these files. " : ""}
              {component.storage === "companion"
                ? "Companion updated and removed with this model; review its recorded terms separately."
                : component.storage === "embedded"
                  ? "This head belongs to the target; it has no separate download or removal."
                  : "Use this Library entry for storage management. The runtime validates the exact target and configuration on load."}
            </p>
          </div>
        );
      })}
    </div>
  );
}
