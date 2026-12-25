/*
 * Derived from vercel/ai-elements (packages/elements/src/shimmer.tsx).
 * Copyright 2023 Vercel, Inc. Licensed under Apache-2.0.
 * Modified by Orvlet: local integration, formatting and adaptations.
 * See THIRD-PARTY-NOTICES.md in the repository root for license and provenance.
 */
"use client";

import { cn } from "../lib/utils.js";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion.js";
import type { MotionProps } from "motion/react";
import { motion } from "motion/react";
import type { CSSProperties, ElementType, JSX } from "react";
import { memo, useMemo } from "react";

type MotionHTMLProps = MotionProps & Record<string, unknown>;

// Cache motion components at module level to avoid creating during render
const motionComponentCache = new Map<
  keyof JSX.IntrinsicElements,
  React.ComponentType<MotionHTMLProps>
>();

const getMotionComponent = (element: keyof JSX.IntrinsicElements) => {
  let component = motionComponentCache.get(element);
  if (!component) {
    component = motion.create(element);
    motionComponentCache.set(element, component);
  }
  return component;
};

export interface TextShimmerProps {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = 2,
  spread = 2,
}: TextShimmerProps) => {
  const MotionComponent = getMotionComponent(Component as keyof JSX.IntrinsicElements);
  const reducedMotion = usePrefersReducedMotion();

  const dynamicSpread = useMemo(() => (children?.length ?? 0) * spread, [children, spread]);

  // The sweep repeats forever; with reduced motion the text stays still in the subtle color.
  if (reducedMotion) {
    return (
      <Component className={cn("relative inline-block text-foreground-subtle", className)}>
        {children}
      </Component>
    );
  }

  return (
    <MotionComponent
      animate={{ backgroundPosition: "0% center" }}
      className={cn(
        "relative inline-block bg-[length:250%_100%,auto] bg-clip-text text-transparent",
        "[--bg:linear-gradient(90deg,#0000_calc(50%-var(--spread)),var(--color-background),#0000_calc(50%+var(--spread)))] [background-repeat:no-repeat,padding-box]",
        className,
      )}
      initial={{ backgroundPosition: "100% center" }}
      style={
        {
          "--spread": `${dynamicSpread}px`,
          // The current topic is not defined ai-elements Depending on the default --color-muted-foreground,
          // The whole here before background-image It will fail due to the lack of variables text-transparent The text is completely invisible.
          // Stay up here token First priority, while returning to a stable existing project --color-foreground-subtle.
          backgroundImage:
            "var(--bg), linear-gradient(var(--color-muted-foreground, var(--color-foreground-subtle)), var(--color-muted-foreground, var(--color-foreground-subtle)))",
        } as CSSProperties
      }
      transition={{
        duration,
        ease: "linear",
        repeat: Number.POSITIVE_INFINITY,
      }}
    >
      {children}
    </MotionComponent>
  );
};

export const Shimmer = memo(ShimmerComponent);
