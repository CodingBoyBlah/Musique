import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePlayerStore } from "../../../store/player.store";
import { playheadMs } from "../../../lib/playClock";
import { fmtMs } from "../../../utils/fmt";

const SEEK_STEP_MS = 5000;

/* The progress line along the foot of the now-playing block, as in the Music
   app: a hairline from the sleeve's left edge to the end of the block, that
   thickens under the pointer.

   Times are not on screen at rest. While the line is hovered or dragged it
   reports so (`onState`), and the block fades elapsed / remaining in over the
   subtitle row, the way the Mac shows them only when you reach for the line.

   Direct manipulation: pointer capture, so a drag keeps tracking off the
   line; the fill follows the pointer 1:1 with no transition; the seek commits
   on release. Pointer cancel drops the drag where it was. */
export const Scrubber = memo(function Scrubber({
  durationMs,
  doSeek,
  onState,
}: {
  durationMs: number;
  doSeek: (ms: number) => void;
  // hovered-or-dragged, and the drag position (null when not dragging)
  onState?: (active: boolean, dragFrac: number | null) => void;
}) {
  const positionMs = usePlayerStore((s) => s.positionMs);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const playbackRate = usePlayerStore((s) => s.playbackRate);
  const [hovered, setHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [dragFrac, setDragFrac] = useState<number | null>(null);
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const gliding = isPlaying && !isDragging && durationMs > 0;

  /* The played line moves every frame, not once a second. While playing, one
     linear Web Animation runs from the play clock to the end of the song and
     the compositor plays it with no main-thread work. Every tick restarts it
     from the clock, so it can't drift; pause, drag or a track change cancels
     it and the inline transform takes over.

     It steps a device pixel at a time: the edge crosses a few pixels a
     second, so a continuous glide asked for 60 fresh frames a second to move
     a twentieth of a pixel. One step per pixel lands on exactly the positions
     the glide passes through, and the frames between are never drawn. */
  useLayoutEffect(() => {
    const el = fillRef.current;
    if (!el || !gliding || typeof el.animate !== "function") return;
    const at = Math.max(0, Math.min(playheadMs(), durationMs));
    const left = (durationMs - at) / (playbackRate > 0 ? playbackRate : 1);
    if (left <= 0) return;
    const px = (el.parentElement?.offsetWidth ?? 0) * (window.devicePixelRatio || 1) * (1 - at / durationMs);
    const anim = el.animate(
      [{ transform: `scaleX(${at / durationMs})` }, { transform: "scaleX(1)" }],
      { duration: left, easing: px >= 1 ? `steps(${Math.ceil(px)}, jump-end)` : "linear", fill: "forwards" },
    );
    return () => {
      // leave the line where it was drawn: positionMs can be up to a tick
      // behind the clock, and on a pause the bar would hop back to it
      try { anim.commitStyles(); } catch { /* element not rendered */ }
      anim.cancel();
    };
  }, [gliding, positionMs, durationMs, playbackRate]);

  // the pointer handlers read these, not state: pointerup can land before the
  // render that would have carried the last pointermove's value
  const draggingRef = useRef(false);
  const dragFracRef = useRef<number | null>(null);

  const activeFrac = isDragging && dragFrac !== null
    ? dragFrac
    : durationMs > 0 ? Math.min(positionMs / durationMs, 1) : 0;

  function fracFromClientX(clientX: number) {
    const el = barRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  }

  function setDrag(f: number | null) {
    dragFracRef.current = f;
    setDragFrac(f);
  }

  function endDrag(commit: boolean) {
    if (!draggingRef.current) return;
    const f = dragFracRef.current;
    if (commit && f !== null && durationMs > 0) doSeek(Math.floor(f * durationMs));
    draggingRef.current = false;
    setIsDragging(false);
    setDrag(null);
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!durationMs || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const f = fracFromClientX(e.clientX);
    draggingRef.current = true;
    setIsDragging(true);
    setDrag(f);
    setHoverFrac(f);
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!durationMs) return;
    const f = fracFromClientX(e.clientX);
    setHoverFrac(f);
    if (draggingRef.current) setDrag(f);
  }

  function onPointerUp(e: React.PointerEvent<HTMLDivElement>) {
    endDrag(true);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* already released */ }
  }

  function onPointerCancel() {
    endDrag(false);
    setHoverFrac(null);
    setHovered(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (!durationMs) return;
    const pos = usePlayerStore.getState().positionMs;
    let target: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") target = pos + SEEK_STEP_MS;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") target = pos - SEEK_STEP_MS;
    else if (e.key === "PageUp") target = pos + durationMs * 0.1;
    else if (e.key === "PageDown") target = pos - durationMs * 0.1;
    else if (e.key === "Home") target = 0;
    else if (e.key === "End") target = durationMs - 1000;
    if (target === null) return;
    e.preventDefault();
    e.stopPropagation();
    doSeek(Math.max(0, Math.min(durationMs, Math.floor(target))));
  }

  const active = (hovered || isDragging) && durationMs > 0;
  const shownMs = Math.floor(activeFrac * durationMs);
  const reportFrac = isDragging ? dragFrac : null;
  useEffect(() => { onState?.(active, reportFrac); }, [active, reportFrac, onState]);
  // the time under the pointer, while hovering without a drag
  const peekFrac = !isDragging && hoverFrac !== null ? hoverFrac : null;

  return (
    <div
      ref={barRef}
      className="scrub"
      data-active={active || undefined}
      data-dragging={isDragging || undefined}
      role="slider"
      tabIndex={durationMs > 0 ? 0 : -1}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(durationMs / 1000)}
      aria-valuenow={Math.round(shownMs / 1000)}
      aria-valuetext={durationMs > 0 ? `${fmtMs(shownMs)} of ${fmtMs(durationMs)}` : "Nothing playing"}
      aria-disabled={durationMs > 0 ? undefined : true}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={() => endDrag(false)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        if (!draggingRef.current) {
          setHovered(false);
          setHoverFrac(null);
        }
      }}
      style={{ cursor: durationMs > 0 ? "pointer" : "default" }}
    >
      {peekFrac !== null && durationMs > 0 && (
        <div className="scrub-peek tnum" aria-hidden style={{ left: `clamp(18px, ${(peekFrac * 100).toFixed(2)}%, calc(100% - 18px))` }}>
          {fmtMs(Math.floor(peekFrac * durationMs))}
        </div>
      )}

      <div className="scrub-track">
        <div
          ref={fillRef}
          className="scrub-fill"
          style={{
            transform: `scaleX(${activeFrac})`,
            // a CSS transition outranks a Web Animation in the cascade, so it
            // must be off while the glide runs or it would re-step every tick
            transition: isDragging || gliding ? "none" : undefined,
          }}
        />
      </div>
    </div>
  );
});
