// Agent Office scene (specs/agent-office.md, "Scene"): one canvas drawing an original 16-bit style
// orbital station deck in three-quarter view, with animated crew sprites, emotes and JRPG-style
// terminal windows. Furniture rises above its tile and is drawn in y-order with the sprites, so
// tall props hide whoever stands behind them. Occupants are real DOM
// buttons laid over their sprites (keyboard focus, names, click-through); the canvas is
// decoration (aria-hidden). Sprites walk only when their real station changes; with motion off
// (reduced motion or hidden pane) they stand at their seats in a static pose and no animation
// frame is requested.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentOfficeOccupant } from "@/app-shell/agentOfficeModel.js";
import {
  OFFICE_DOOR,
  OFFICE_HEIGHT,
  OFFICE_TILE,
  OFFICE_WIDTH,
  assignOfficeSeats,
  officePath,
  walkPosition,
  type Facing,
  type OfficeSeat,
} from "@/app-shell/agentOfficeMap.js";
import { drawSprite, officeMarkerColor } from "@/app-shell/agentOfficePixelArt.js";
import { drawAmbient, drawOutfit, drawPose, outfitFor, polishPalette } from "@/app-shell/agentOfficePolish.js";
import { drawOfficeMap } from "@/app-shell/agentOfficeStationMap.js";
import { OFFICE_PROP_ROWS, drawOfficePropRow, propRowDepth } from "@/app-shell/agentOfficeStationProps.js";
import { dialogueSize, drawDialogue, drawEmote, type DialogueBox } from "@/app-shell/agentOfficePixelText.js";

export interface AgentOfficeSceneProps {
  seated: readonly AgentOfficeOccupant[];
  /** False pauses every animation (reduced motion or hidden pane): static poses, no rAF. */
  motion: boolean;
  /** Scene scale 0.75–1.5 (session-only zoom). */
  zoom: number;
  /** Night palette for the dark app theme. */
  night: boolean;
  onSelect: (occupant: AgentOfficeOccupant) => void;
}

interface Actor {
  path: { x: number; y: number }[];
  startedAt: number;
  seat: OfficeSeat;
}

const SPRITE_LIFT = 5; // sprites stand on their tile and overlap the tile above, JRPG style
const MAX_WINDOWS = 5;
const IDLE_FRAME_MS = 140;

function overlaps(a: DialogueBox, b: DialogueBox): boolean {
  return a.x < b.x + b.width + 1 && b.x < a.x + a.width + 1 && a.y < b.y + b.height + 1 && b.y < a.y + a.height + 1;
}

const WINDOW_PRIORITY: Record<AgentOfficeOccupant["zone"], number> = { waiting: 0, blocked: 1, working: 2, idle: 3, done: 4 };

const WALK_CYCLE: readonly (0 | 1 | 2)[] = [1, 0, 2, 0];

export const AgentOfficeScene = memo(function AgentOfficeScene({ seated, motion, zoom, night, onSelect }: AgentOfficeSceneProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const mapCacheRef = useRef<{ night: boolean; canvas: HTMLCanvasElement; props: Map<number, HTMLCanvasElement> } | null>(null);
  const actorsRef = useRef(new Map<string, Actor>());
  const firstLayoutRef = useRef(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [pixelScale, setPixelScale] = useState(2);

  const seats = useMemo(() => assignOfficeSeats(seated), [seated]);

  // Seat changes start walks (real state changes only). Newcomers walk in from the door, except on
  // the first layout and with motion off, where everyone simply stands at their seat.
  useEffect(() => {
    const now = performance.now();
    const actors = actorsRef.current;
    for (const key of [...actors.keys()]) if (!seats.has(key)) actors.delete(key);
    for (const [key, seat] of seats) {
      const actor = actors.get(key);
      if (!actor) {
        const from = firstLayoutRef.current || !motion ? seat : OFFICE_DOOR;
        actors.set(key, { path: officePath(from, seat), startedAt: now, seat });
        continue;
      }
      if (actor.seat.x === seat.x && actor.seat.y === seat.y) {
        actor.seat = seat;
        continue;
      }
      const current = walkPosition(actor.path, now - actor.startedAt);
      const from = { x: Math.round(current.x), y: Math.round(current.y) };
      actors.set(key, { path: motion ? officePath(from, seat) : [seat], startedAt: now, seat });
    }
    firstLayoutRef.current = false;
  }, [motion, seats]);

  // Internal resolution: an integer multiple of the 320x224 world so every art pixel is a square.
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const read = () => {
      const width = wrapper.getBoundingClientRect().width;
      const dpr = window.devicePixelRatio || 1;
      setPixelScale(Math.max(1, Math.min(8, Math.round((width * dpr) / OFFICE_WIDTH))));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, []);

  const draw = useCallback(
    (now: number): boolean => {
      const canvas = canvasRef.current;
      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas?.getContext("2d") ?? null;
      } catch {
        ctx = null;
      }
      if (!canvas || !ctx) return false;
      if (canvas.width !== OFFICE_WIDTH * pixelScale) canvas.width = OFFICE_WIDTH * pixelScale;
      if (canvas.height !== OFFICE_HEIGHT * pixelScale) canvas.height = OFFICE_HEIGHT * pixelScale;
      ctx.imageSmoothingEnabled = false;
      ctx.setTransform(pixelScale, 0, 0, pixelScale, 0, 0);

      if (!mapCacheRef.current || mapCacheRef.current.night !== night) {
        const map = document.createElement("canvas");
        map.width = OFFICE_WIDTH;
        map.height = OFFICE_HEIGHT;
        const mapCtx = map.getContext("2d");
        if (mapCtx) drawOfficeMap(mapCtx, night);
        // One transparent layer per prop row, so props and sprites interleave by depth.
        const props = new Map<number, HTMLCanvasElement>();
        for (const row of OFFICE_PROP_ROWS) {
          const layer = document.createElement("canvas");
          layer.width = OFFICE_WIDTH;
          layer.height = OFFICE_HEIGHT;
          const layerCtx = layer.getContext("2d");
          if (layerCtx) drawOfficePropRow(layerCtx, night, row);
          props.set(row, layer);
        }
        mapCacheRef.current = { night, canvas: map, props };
      }
      const cache = mapCacheRef.current;
      ctx.drawImage(cache.canvas, 0, 0);

      const tick = Math.floor(now / IDLE_FRAME_MS);
      let walking = false;
      const walkingKeys = new Set<string>();
      const placed: { occupant: AgentOfficeOccupant; x: number; y: number; depth: number; facing: Facing; frame: 0 | 1 | 2; bob: number }[] = [];
      for (const occupant of seated) {
        const actor = actorsRef.current.get(occupant.key);
        if (!actor) continue;
        const position = motion
          ? walkPosition(actor.path, now - actor.startedAt)
          : { x: actor.seat.x, y: actor.seat.y, facing: actor.seat.facing, arrived: true };
        walking ||= !position.arrived;
        if (!position.arrived) walkingKeys.add(occupant.key);
        placed.push({
          occupant,
          x: Math.round(position.x * OFFICE_TILE),
          y: Math.round(position.y * OFFICE_TILE) - SPRITE_LIFT,
          depth: Math.round(position.y * OFFICE_TILE) + OFFICE_TILE,
          facing: position.arrived ? actor.seat.facing : position.facing,
          // A four-pose walk: step, pass, step on the other foot, pass.
          frame: position.arrived ? 0 : WALK_CYCLE[tick % 4]!,
          // Working sprites bob at their station; a walker rises a pixel on the passing pose; nothing else moves without a state change.
          bob: !motion ? 0 : position.arrived ? ((occupant.zone === "working" || occupant.zone === "done") && tick % 4 < 2 ? 1 : 0) : WALK_CYCLE[tick % 4] === 0 ? 1 : 0,
        });
      }
      // Draw back to front: prop rows and sprites by their feet line. At equal depth the prop
      // goes first, so a sprite sitting on a bench or a seat is drawn on it.
      placed.sort((a, b) => a.depth - b.depth || a.x - b.x);
      let rowIndex = 0;
      const drawPropsUpTo = (depth: number) => {
        while (rowIndex < OFFICE_PROP_ROWS.length && propRowDepth(OFFICE_PROP_ROWS[rowIndex]!) <= depth) {
          const layer = cache.props.get(OFFICE_PROP_ROWS[rowIndex]!);
          if (layer) ctx.drawImage(layer, 0, 0);
          rowIndex += 1;
        }
      };
      for (const { occupant, x, y, depth, facing, frame, bob } of placed) {
        drawPropsUpTo(depth);
        drawSprite(ctx, { key: occupant.key, shirt: occupant.color }, facing, frame, x, y, night, bob);
        const arrived = !walkingKeys.has(occupant.key);
        drawOutfit(ctx, outfitFor(occupant.role, occupant.key), facing, x, y - bob, night);
        drawPose(ctx, { zone: occupant.zone, arrived, facing, key: occupant.key, shirt: occupant.color }, x, y - bob, night, tick, motion);
      }
      drawPropsUpTo(Number.POSITIVE_INFINITY);
      // Ambient motion over the props: monitor scan lines, blinking lights, steam. Still pixels with reduced motion.
      drawAmbient(ctx, polishPalette(night), tick, motion);
      const selected = placed.find(({ occupant }) => occupant.key === selectedKey);
      if (selected) {
        ctx.fillStyle = officeMarkerColor(night);
        ctx.fillRect(selected.x + 6, selected.y - 4, 4, 1);
        ctx.fillRect(selected.x + 7, selected.y - 3, 2, 1);
      }
      for (const { occupant, x, y } of placed) {
        if (occupant.emote) drawEmote(ctx, occupant.emote, x + 8, y - 1, night, motion ? Math.floor(tick / 4) : 0);
      }
      // JRPG windows: the selected occupant first, then those that need the user, then workers.
      const boxes: DialogueBox[] = [];
      const candidates = placed
        .filter(({ occupant }) => occupant.key === selectedKey || occupant.zone === "waiting" || occupant.zone === "blocked" || occupant.zone === "working")
        .toSorted(
          (a, b) =>
            Number(b.occupant.key === selectedKey) - Number(a.occupant.key === selectedKey) ||
            WINDOW_PRIORITY[a.occupant.zone] - WINDOW_PRIORITY[b.occupant.zone],
        );
      for (const { occupant, x, y } of candidates) {
        if (boxes.length >= MAX_WINDOWS) break;
        const status = occupant.zone === "waiting" ? `${occupant.statusText}!`.replace(/!!$/u, "!") : occupant.statusText;
        const size = dialogueSize(occupant.name, status);
        let boxY = y - 11 - size.height;
        if (boxY < 2) boxY = y + 22;
        const box: DialogueBox = {
          x: Math.max(2, Math.min(OFFICE_WIDTH - size.width - 2, x + 8 - Math.round(size.width / 2))),
          y: Math.max(2, Math.min(OFFICE_HEIGHT - size.height - 2, boxY)),
          ...size,
        };
        if (occupant.key !== selectedKey && boxes.some((other) => overlaps(other, box))) continue;
        boxes.push(box);
        drawDialogue(ctx, box, occupant.name, status, occupant.zone === "waiting" || occupant.zone === "blocked", night);
      }
      return walking;
    },
    [motion, night, pixelScale, seated, selectedKey],
  );

  // Static: draw once per change. Motion: a requestAnimationFrame loop while visible, redrawing
  // every frame only while someone walks and at the sprite frame rate otherwise.
  useEffect(() => {
    if (!motion) {
      draw(0);
      return;
    }
    let raf = 0;
    let last = -Infinity;
    let walking = true;
    const loop = (now: number) => {
      if (walking || now - last >= IDLE_FRAME_MS) {
        walking = draw(now);
        last = now;
      }
      raf = window.requestAnimationFrame(loop);
    };
    raf = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(raf);
  }, [draw, motion]);

  return (
    <div
      className="agent-office-scene relative w-full overflow-x-auto overflow-y-hidden rounded-lg border border-border"
      data-motion={motion ? "on" : "off"}
      data-night={night ? "true" : "false"}
      data-testid="agent-office-scene"
    >
      <div ref={wrapperRef} className="relative" style={{ width: `${zoom * 100}%`, aspectRatio: `${OFFICE_WIDTH} / ${OFFICE_HEIGHT}` }}>
        <canvas ref={canvasRef} aria-hidden="true" className="absolute inset-0 block h-full w-full" />
        {seated.map((occupant) => {
          const seat = seats.get(occupant.key);
          if (!seat) return null;
          return (
            <button
              key={occupant.key}
              type="button"
              data-testid="agent-office-occupant"
              data-zone={occupant.zone}
              data-station={occupant.station}
              data-occupant-key={occupant.key}
              className="absolute rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              style={{
                left: `${((seat.x * OFFICE_TILE) / OFFICE_WIDTH) * 100}%`,
                top: `${((seat.y * OFFICE_TILE - SPRITE_LIFT) / OFFICE_HEIGHT) * 100}%`,
                width: `${(OFFICE_TILE / OFFICE_WIDTH) * 100}%`,
                height: `${((OFFICE_TILE + SPRITE_LIFT) / OFFICE_HEIGHT) * 100}%`,
              }}
              title={`${occupant.name} — ${occupant.statusText}`}
              aria-label={`${occupant.name}, ${occupant.role}, ${occupant.statusText}`}
              onClick={() => onSelect(occupant)}
              onFocus={() => setSelectedKey(occupant.key)}
              onBlur={() => setSelectedKey((key) => (key === occupant.key ? null : key))}
              onMouseEnter={() => setSelectedKey(occupant.key)}
              onMouseLeave={() => setSelectedKey((key) => (key === occupant.key ? null : key))}
            />
          );
        })}
      </div>
    </div>
  );
});
