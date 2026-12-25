// Modified by Orvlet: uses first-party GPU-composited orvletFlow canvas (zero @xyflow/react dependency).
import type { ReactFlowProps } from "@/lib/orvletFlow.js";
import { Background, ReactFlow } from "@/lib/orvletFlow.js";
import type { ReactNode } from "react";

type CanvasProps = ReactFlowProps & {
  children?: ReactNode;
};

const deleteKeyCode = ["Backspace", "Delete"];

export const Canvas = ({ children, ...props }: CanvasProps) => (
  <ReactFlow
    deleteKeyCode={deleteKeyCode}
    fitView
    panOnDrag={false}
    panOnScroll
    selectionOnDrag={true}
    zoomOnDoubleClick={false}
    {...props}
  >
    <Background bgColor="var(--sidebar)" />
    {children}
  </ReactFlow>
);
