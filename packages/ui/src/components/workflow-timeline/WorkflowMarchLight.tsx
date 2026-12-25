/**
 * The lane-side light: the control flow enters the side where the running station goes,
 * in SVG just over 1.5px, the road drawn with a `userSpaceOnUse` gradient — fully transparent from the start up to 80%,
 * then fully lit, tapering to the brightest head of the light in the direction the control flow moves, as if the light illuminated the way it came
 * from the past (control flow moves along this side); the motion belongs to `wf-lamp-running`, a rotating path that preceded it,
 * the glow of a colorful dashed line, read as "the path still goes from the previous station to this station."
 *
 * The gradient x runs along the road at both x ends; the timeline's arcs, crossings and combined curves are lateral, except for the two shortened curves, that is enough.
 * The end x is the same path (not in the rear line, but keeping it) at the y place. `id` is the same call; within one SVG it must be unique.
 */
export interface MarchLightProps {
  /** The light's path; the arc is a short 6px one standing at the root of the shell. */
  d: string;
  /** The start of the route (the flow's control point). */
  from: { x: number; y: number };
  /** The end of the route (the head of the running light). */
  to: { x: number; y: number };
  id: string;
}

export function MarchLight({ d, from, id, to }: MarchLightProps) {
  const alongY = from.x === to.x;
  return (
    <>
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={id}
          x1={alongY ? 0 : from.x}
          x2={alongY ? 0 : to.x}
          y1={alongY ? from.y : 0}
          y2={alongY ? to.y : 0}
        >
          <stop offset={0} stopColor="var(--color-warning)" stopOpacity={0} />
          <stop offset={0.8} stopColor="var(--color-warning)" />
        </linearGradient>
      </defs>
      <path
        className="wf-lit"
        d={d}
        data-testid="workflow-march-light"
        fill="none"
        stroke={`url(#${id})`}
      />
    </>
  );
}
