// Settings → Appearance → Places map background (specs/places-basemap.md). Schematic only is the
// default; a local tile pack is checked by the Local Host before it is saved; a tile URL needs an
// attribution and the user's explicit consent.
import { useId, useState } from "react";
import {
  normalizeAppearancePreferences,
  placesBasemapTemplateIssue,
  PLACES_BASEMAP_ATTRIBUTION_MAX_CHARS,
  PLACES_BASEMAP_TEMPLATE_MAX_CHARS,
  type PlacesBasemapPreference,
} from "@orvlet/shared/appearance-preferences";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { writeAppearancePatch } from "@/settings/appearanceWrites.js";
import { applyAppearancePreferences, storeAppearancePreferences } from "@/lib/appearancePreferences.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

type Mode = "off" | "pack" | "url";

export const PLACES_BASEMAP_CONSENT_TEXT =
  "Map tiles will be requested from this host whenever a places card shows its map. The requests reveal which area you are looking at.";

export function PlacesBasemapSettings() {
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const learning = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const current = preferences.placesBasemap;
  const [mode, setMode] = useState<Mode>(current?.kind ?? "off");
  const [template, setTemplate] = useState(current?.kind === "url" ? current.template : "");
  const [attribution, setAttribution] = useState(current?.kind === "url" ? current.attribution : "");
  const [consent, setConsent] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = useId();

  const save = (placesBasemap: PlacesBasemapPreference | undefined) => {
    void writeAppearancePatch(preferences, { placesBasemap }, {
      apply: (stored) => {
        storeAppearancePreferences(stored);
        applyAppearancePreferences(stored);
      },
      persist: (stored) => update({ appearancePreferences: stored }),
      onError: (error) => logger.warn("[appearance] could not save the places map background", error),
    });
  };

  const choosePack = async () => {
    setMessage(null);
    if (!learning) {
      setMessage("Choosing a tile pack needs the local Host.");
      return;
    }
    const path = await platform.selectFile();
    if (!path) return;
    setBusy(true);
    try {
      const description = await learning.describeMapTilePack({ path });
      const name = path.split("/").at(-1) ?? path;
      save({ kind: "pack", path, name });
      setMessage(
        `Using ${name}: ${description.format === "pmtiles" ? "PMTiles" : "MBTiles"}, ${description.tileType === "mvt" ? "vector" : description.tileType.toUpperCase()} tiles, zoom ${description.minZoom}–${description.maxZoom}${description.attribution ? `, ${description.attribution}` : ", no attribution stated"}.`,
      );
    } catch (error) {
      setMessage(`That file was not saved: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const templateIssue = template ? placesBasemapTemplateIssue(template.trim()) : null;
  const canUseUrl = Boolean(template.trim()) && !templateIssue && Boolean(attribution.trim()) && consent;

  return (
    <SettingsSubsection
      title="Places map background"
      description="Places cards draw a schematic map from coordinates. You can put real map tiles under it from a tile pack on this computer or a tile server you choose. Orvlet has no default tile server and no routing service."
    >
      <SettingsRow
        label="Map background"
        description={
          current?.kind === "pack"
            ? `Tile pack: ${current.name}`
            : current?.kind === "url"
              ? `Tile URL on ${(() => {
                  try {
                    return new URL(current.template.replace(/\{[zxy]\}/gu, "0")).host;
                  } catch {
                    return "a tile host";
                  }
                })()} (consented ${current.consentedAt.slice(0, 10)})`
              : "Schematic only"
        }
        control={
          <Select
            value={mode}
            onValueChange={(value) => {
              setMessage(null);
              setMode(value as Mode);
              if (value === "off") save(undefined);
            }}
          >
            <SelectTrigger size="lg" aria-label="Map background" className="w-56 min-w-0 justify-between" data-testid="places-basemap-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">Schematic only</SelectItem>
              <SelectItem value="pack">Local tile pack</SelectItem>
              <SelectItem value="url">Tile URL</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      {mode === "pack" ? (
        <SettingsRow
          label="Tile pack"
          description="An MBTiles or PMTiles file (raster or vector tiles). It is read by the local Host; nothing is uploaded."
          control={
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void choosePack()} data-testid="places-basemap-choose-pack">
              {current?.kind === "pack" ? "Choose another pack…" : "Choose tile pack…"}
            </Button>
          }
        />
      ) : null}
      {mode === "url" ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
          <label className="text-ui-caption" htmlFor={`${ids}-template`}>
            Tile URL template
          </label>
          <Input
            id={`${ids}-template`}
            value={template}
            maxLength={PLACES_BASEMAP_TEMPLATE_MAX_CHARS}
            placeholder="https://tiles.example/{z}/{x}/{y}.png"
            onChange={(event) => {
              setTemplate(event.target.value);
              setConsent(false);
            }}
          />
          {templateIssue ? <p className="text-ui-sm text-destructive">{templateIssue}</p> : null}
          <label className="text-ui-caption" htmlFor={`${ids}-attribution`}>
            Attribution (shown under the map)
          </label>
          <Input
            id={`${ids}-attribution`}
            value={attribution}
            maxLength={PLACES_BASEMAP_ATTRIBUTION_MAX_CHARS}
            placeholder="© the tile provider and data contributors"
            onChange={(event) => setAttribution(event.target.value)}
          />
          <label className="flex items-start gap-2 text-ui-sm text-foreground-subtle" htmlFor={`${ids}-consent`}>
            <Checkbox id={`${ids}-consent`} checked={consent} onCheckedChange={(value) => setConsent(value === true)} className="mt-0.5" />
            <span>{PLACES_BASEMAP_CONSENT_TEXT}</span>
          </label>
          <div className="flex justify-end">
            <Button
              size="sm"
              disabled={!canUseUrl}
              onClick={() => {
                save({ kind: "url", template: template.trim(), attribution: attribution.trim(), consentedAt: new Date().toISOString() });
                setMessage("Tile URL saved. Places cards offer Show map background.");
              }}
            >
              Use this tile URL
            </Button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="places-basemap-message">
          {message}
        </p>
      ) : null}
    </SettingsSubsection>
  );
}
