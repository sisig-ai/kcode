import { type PointerEvent as ReactPointerEvent, useRef, useState } from "react";

import {
  clampMaestroPanelPosition,
  exceedsMaestroDragThreshold,
  isMaestroHeaderDragTarget,
  type MaestroPillPosition,
  type MaestroViewport,
} from "./maestro.logic";

interface PanelDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
  moved: boolean;
  position: MaestroPillPosition | null;
}

export interface MaestroPanelDragHandlers {
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
}

/** Press-and-hold on the header moves the whole panel; the store keeps the drop position. */
export function useMaestroPanelDrag(input: {
  readonly enabled: boolean;
  readonly viewport: MaestroViewport;
  readonly size: { readonly width: number; readonly height: number };
  readonly onMove: (position: MaestroPillPosition) => void;
}): {
  readonly dragPosition: MaestroPillPosition | null;
  readonly dragging: boolean;
  readonly handlers: MaestroPanelDragHandlers;
} {
  const { enabled, viewport, size, onMove } = input;
  const [dragPosition, setDragPosition] = useState<MaestroPillPosition | null>(null);
  const dragRef = useRef<PanelDrag | null>(null);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !enabled) return;
    if (!isMaestroHeaderDragTarget(event.target, event.currentTarget)) return;
    const panel = event.currentTarget.closest("[data-maestro-panel]");
    if (panel === null) return;
    const rect = panel.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
      position: null,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (!drag.moved) {
      // A press released away from the header leaves no pointerup here; a later
      // hover must not resume that stale press.
      if (event.buttons === 0) {
        dragRef.current = null;
        return;
      }
      if (
        !exceedsMaestroDragThreshold(
          { x: drag.startX, y: drag.startY },
          { x: event.clientX, y: event.clientY },
        )
      ) {
        return;
      }
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
    }
    const next = clampMaestroPanelPosition(
      {
        x: drag.originX + event.clientX - drag.startX,
        y: drag.originY + event.clientY - drag.startY,
      },
      size,
      viewport,
    );
    drag.position = next;
    setDragPosition(next);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (!drag.moved) return;
    if (drag.position !== null) onMove(drag.position);
    setDragPosition(null);
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragPosition(null);
  };

  return {
    dragPosition,
    dragging: dragPosition !== null,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel },
  };
}
