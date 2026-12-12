import { useCallback, useEffect, useRef, useState } from "react";

/* Drag a row to a new place in a list, on pointer events. (Tauri's own
   file-drop handling swallows the browser's drag-and-drop events on
   Windows, so the HTML5 API can't be used.)

   The list element carries `data-drag-list`, each row `data-drag-row`. `to`
   is the insertion point in the list as it was before the move (0..n). The
   page scrolls when the pointer nears the top or bottom of its scroller. */
export function useRowDrag(onDrop: (from: number, to: number) => void) {
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  useEffect(() => () => cleanupRef.current?.(), []);

  const start = useCallback((from: number) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const list = (e.currentTarget as HTMLElement).closest("[data-drag-list]") as HTMLElement | null;
    if (!list) return;
    let scroller: HTMLElement | null = list.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;

    let to = from;
    let lastY = e.clientY;
    setDrag({ from, to });

    const locate = (y: number) => {
      const rows = list.querySelectorAll<HTMLElement>("[data-drag-row]");
      let t = rows.length;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i].getBoundingClientRect();
        if (y < r.top + r.height / 2) {
          t = i;
          break;
        }
      }
      if (t !== to) {
        to = t;
        setDrag({ from, to });
      }
    };

    let raf = 0;
    const edgeScroll = () => {
      raf = 0;
      if (!scroller) return;
      const r = scroller.getBoundingClientRect();
      const edge = 64;
      const dy = lastY < r.top + edge ? -(r.top + edge - lastY) : lastY > r.bottom - edge ? lastY - (r.bottom - edge) : 0;
      if (dy !== 0) {
        scroller.scrollTop += Math.max(-24, Math.min(24, dy / 2));
        locate(lastY);
        raf = requestAnimationFrame(edgeScroll);
      }
    };

    const move = (ev: PointerEvent) => {
      lastY = ev.clientY;
      locate(lastY);
      if (!raf) raf = requestAnimationFrame(edgeScroll);
    };
    const finish = (commit: boolean) => {
      cleanup();
      setDrag(null);
      if (commit && to !== from && to !== from + 1) dropRef.current(from, to);
    };
    const up = () => finish(true);
    const key = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") finish(false);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", key);
      if (raf) cancelAnimationFrame(raf);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      cleanupRef.current = null;
    };
    cleanupRef.current = cleanup;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", key);
  }, []);

  return { drag, start };
}

/** `list` with the item at `from` moved to insertion point `to` (see useRowDrag) */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  const [item] = out.splice(from, 1);
  out.splice(to > from ? to - 1 : to, 0, item);
  return out;
}
