import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";

const DRAG_THRESHOLD_PX = 6;
const CLICK_SUPPRESS_MS = 250;
const INTERACTIVE_SELECTOR = 'button, input, textarea, select, a, [data-no-card-drag="true"]';
const DRAG_HANDLE_SELECTOR = '[data-card-drag-handle="true"]';

export interface CardDragState {
  draggingSlotId: number | null;
  dragOverSlotId: number | null;
  pointerX: number;
  pointerY: number;
}

interface DragSession {
  slotId: number;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  dragOverSlotId: number | null;
}

const INITIAL_DRAG_STATE: CardDragState = {
  draggingSlotId: null,
  dragOverSlotId: null,
  pointerX: 0,
  pointerY: 0
};

function resolveSlotIdAtPoint(clientX: number, clientY: number, sourceSlotId: number): number | null {
  const hitElement = document.elementFromPoint(clientX, clientY);
  const slotContainer = hitElement?.closest<HTMLElement>("[data-slot-id]");
  if (!slotContainer) return null;

  const parsedId = Number.parseInt(slotContainer.dataset.slotId ?? "", 10);
  if (!Number.isFinite(parsedId) || parsedId === sourceSlotId) return null;
  return parsedId;
}

/**
 * Pointer-based card drag-and-drop reordering hook that operates cleanly inside Tauri WebView2
 * without HTML5 drag interference and preserves buttons, sliders, and seek bars.
 */
export function useCardDragReorder(onReorder: (sourceSlotId: number, targetSlotId: number) => void) {
  const [dragState, setDragState] = useState<CardDragState>(INITIAL_DRAG_STATE);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const sessionRef = useRef<DragSession | null>(null);
  const suppressClickUntilRef = useRef(0);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const cleanup = useCallback(() => {
    cleanupListenersRef.current?.();
    cleanupListenersRef.current = null;
    sessionRef.current = null;
    document.body.style.cursor = "";
    setDragState(INITIAL_DRAG_STATE);
  }, []);

  useEffect(() => cleanup, [cleanup]);

  const handleCardPointerDown = useCallback(
    (slotId: number, e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;

      const target = e.target as HTMLElement | null;
      if (!target) return;

      const isDragHandle = Boolean(target.closest(DRAG_HANDLE_SELECTOR));
      if (!isDragHandle && target.closest(INTERACTIVE_SELECTOR)) return;

      if (isDragHandle) {
        e.preventDefault();
      }

      cleanup();

      const session: DragSession = {
        slotId,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        dragOverSlotId: null
      };
      sessionRef.current = session;

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const current = sessionRef.current;
        if (!current || moveEvent.pointerId !== current.pointerId) return;

        if (!current.active) {
          const distance = Math.hypot(moveEvent.clientX - current.startX, moveEvent.clientY - current.startY);
          if (distance < DRAG_THRESHOLD_PX) return;
          current.active = true;
          document.body.style.cursor = "grabbing";
        }

        const overSlotId = resolveSlotIdAtPoint(moveEvent.clientX, moveEvent.clientY, current.slotId);
        current.dragOverSlotId = overSlotId;
        setDragState({
          draggingSlotId: current.slotId,
          dragOverSlotId: overSlotId,
          pointerX: moveEvent.clientX,
          pointerY: moveEvent.clientY
        });
      };

      const finishDrag = (endEvent: PointerEvent, commitReorder: boolean) => {
        const current = sessionRef.current;
        if (!current || endEvent.pointerId !== current.pointerId) return;

        const wasActive = current.active;
        const sourceId = current.slotId;
        const targetId = commitReorder
          ? resolveSlotIdAtPoint(endEvent.clientX, endEvent.clientY, sourceId) ?? current.dragOverSlotId
          : null;

        cleanup();

        if (wasActive) {
          suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
          if (commitReorder && targetId !== null && targetId !== sourceId) {
            onReorderRef.current(sourceId, targetId);
          }
        }
      };

      const handlePointerUp = (upEvent: PointerEvent) => finishDrag(upEvent, true);
      const handlePointerCancel = (cancelEvent: PointerEvent) => finishDrag(cancelEvent, false);
      const handleKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === "Escape" && sessionRef.current) {
          cleanup();
        }
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("keydown", handleKeyDown);

      cleanupListenersRef.current = () => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("keydown", handleKeyDown);
      };
    },
    [cleanup]
  );

  const handleClickCapture = useCallback((e: React.MouseEvent) => {
    if (Date.now() < suppressClickUntilRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  return {
    dragState,
    handleCardPointerDown,
    handleClickCapture
  };
}
