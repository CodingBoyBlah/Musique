import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createScrollSpring, type ScrollSpring } from "../lib/scrollSpring";
import type { OverlappingVoice } from "../lib/lyricsRows";
import { LEAD_MS, planMove } from "../lib/lyricCamera";

/* Keep the sung line in view - until the reader takes the column.
 *
 * Shared by the side panel and the immersive view. Three rules:
 *
 * 1. The first placement is a jump. On open, on coming back to the Lyrics
 *    tab, and on a new track, the column starts at the top; tweening from there
 *    to the current line raced the whole song past the reader. Only line-to-line
 *    movement animates.
 *
 * 2. Line to line, one spring (lib/scrollSpring) that keeps its velocity, so
 *    fast verses glide instead of kicking on every line. Its speed is capped.
 *    The camera follows one anchor that only ever moves forward in time: the
 *    lead voice of the newest line. Older lines still being sung, backing
 *    vocals and duet answers are never chased - chasing them is what pulled the
 *    column back up each time one ended. It sets off a moment before each new
 *    line starts, so the line arrives with the singer, and when a row above
 *    changes height (a finished backing vocal folding away) the scroll moves
 *    with it in the same frame, so nothing on screen jumps (lib/lyricCamera).
 *
 * 3. The reader always wins. A wheel, a touch, a scroll key or a grab of the
 *    scrollbar stops the spring on the spot and lets go of the column - the
 *    next line change used to haul anyone re-reading a verse straight back
 *    down. Following picks up again after a few quiet seconds, the moment the
 *    reader scrolls the current line back into view themselves, or when they
 *    ask for it (`recenter`, behind the "Back to current line" pill).
 */

const IDLE_RESUME_MS = 3000;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export function useLyricFollow({
  scrollRef,
  rowRefs,
  active,
  resetKey,
  trackKey,
  targetFor,
  reduceMotion,
  layoutKey,
  rowStarts,
  getClock,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  rowRefs: RefObject<(HTMLDivElement | null)[]>;
  active: number;
  /** voices still being sung from other rows. Not followed (see 2. above);
      kept so the callers' shape doesn't change */
  overlapping?: OverlappingVoice[];
  /** changes whenever the column's rows are rebuilt (loaded, upgraded) */
  resetKey: unknown;
  /** changes only when the song changes. a mid-song rebuild (word timings
      arriving) must not yank a reader who has scrolled away back to the line */
  trackKey: unknown;
  /** where the column should rest for this row */
  targetFor: (row: HTMLDivElement, cont: HTMLDivElement) => number;
  reduceMotion: boolean | null;
  /** remeasure when visibility preferences change the row heights */
  layoutKey?: unknown;
  /** each row's start, and the playback clock: to set off for the next line
      a moment before it starts */
  rowStarts?: number[];
  getClock?: () => number;
}) {
  const [detached, setDetached] = useState(false);
  const detachedRef = useRef(false);
  const placedRef = useRef(false);
  const springRef = useRef<{ el: HTMLElement; spring: ScrollSpring } | null>(null);
  const idleRef = useRef(0);
  const waitRef = useRef(0);
  const leadRef = useRef(0);
  const lastMoveRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const targetForRef = useRef(targetFor);
  targetForRef.current = targetFor;
  const clockRef = useRef(getClock);
  clockRef.current = getClock;

  const springFor = (cont: HTMLDivElement) => {
    if (springRef.current?.el !== cont) {
      springRef.current?.spring.stop();
      springRef.current = { el: cont, spring: createScrollSpring(cont) };
    }
    return springRef.current.spring;
  };

  const attach = useCallback(() => {
    window.clearTimeout(idleRef.current);
    detachedRef.current = false;
    setDetached(false);
  }, []);

  // new song: forget where we were, place without motion, follow again
  useEffect(() => {
    placedRef.current = false;
    attach();
  }, [trackKey, attach]);

  // rows rebuilt (the new song's lyrics landing, or an upgrade): re-place
  // without motion if we're following. if the reader has scrolled away,
  // leave them exactly where they are.
  useEffect(() => {
    if (!detachedRef.current) placedRef.current = false;
  }, [resetKey]);

  useEffect(() => {
    if (detached || active < 0) return;
    const cont = scrollRef.current;
    if (!cont || !rowRefs.current?.[active]) return;

    // where the column rests for a row: its lead voice on the reading line.
    // The lead, not the row's box, so a backing vocal opening up underneath
    // doesn't move the target
    const restFor = (row: HTMLDivElement) => {
      const lead = row.querySelector<HTMLElement>('[data-lyric-secondary="false"]');
      if (!lead) return targetForRef.current(row, cont);
      // layout boxes only (offsets), never getBoundingClientRect: the active
      // line scales up as it lights, and a measure taken mid-animation gave a
      // different target each time it was read, so the column drifted back
      let top = 0;
      for (let el: HTMLElement | null = lead; el && el !== row; el = el.offsetParent as HTMLElement | null) {
        top += el.offsetTop;
        if (el.offsetParent === null) break;
      }
      const leadCenter = top + lead.offsetHeight / 2;
      // the reading line targetFor puts a row's centre on, for the lead instead
      return targetForRef.current(row, cont) + leadCenter - row.clientHeight / 2;
    };

    let anchorRow = active;
    const goTo = (index: number) => {
      const row = rowRefs.current?.[index];
      if (!row || detachedRef.current) return;
      anchorRow = index;
      const spring = springFor(cont);
      const target = restFor(row);
      if (!placedRef.current || reduceMotion) {
        spring.jump(target);
        placedRef.current = true;
        lastMoveRef.current = performance.now();
        return;
      }
      const heading = spring.running ? spring.target : cont.scrollTop;
      const step = planMove(target, heading, performance.now(), lastMoveRef.current);
      if (step.kind === "stay") return;
      if (step.kind === "wait") {
        window.clearTimeout(waitRef.current);
        waitRef.current = window.setTimeout(() => goTo(anchorRow), step.ms);
        return;
      }
      lastMoveRef.current = performance.now();
      spring.to(target);
    };
    goTo(active);

    // set off for the next line a beat early, so it lands as it's sung
    const next = active + 1;
    const scheduleLead = () => {
      const start = rowStarts?.[next];
      const now = clockRef.current?.();
      if (start === undefined || now === undefined || !rowRefs.current?.[next]) return;
      const wait = start - LEAD_MS - now;
      if (wait > 30_000) return;
      leadRef.current = window.setTimeout(() => {
        // paused, or seeked away, since: only go if the line really is next
        const at = clockRef.current?.() ?? 0;
        if (at >= start - LEAD_MS - 40 && at < start) goTo(next);
        else if (at < start - LEAD_MS - 40) scheduleLead();
      }, Math.max(0, wait));
    };
    scheduleLead();

    // a row above changing height moves everything under it: move the scroll
    // with it in the same frame (scroll anchoring), so the line being sung
    // stays put while a finished backing vocal folds away above it
    let anchorTop = rowRefs.current[anchorRow]?.offsetTop ?? 0;
    const observer = new ResizeObserver(() => {
      if (detachedRef.current) return;
      const row = rowRefs.current?.[anchorRow];
      if (!row) return;
      const top = row.offsetTop;
      if (top !== anchorTop) springFor(cont).shift(top - anchorTop);
      anchorTop = top;
    });
    observer.observe(cont);
    for (const row of rowRefs.current) {
      if (row) observer.observe(row);
    }
    const rebase = window.setTimeout(() => { anchorTop = rowRefs.current?.[anchorRow]?.offsetTop ?? anchorTop; });
    return () => {
      observer.disconnect();
      window.clearTimeout(waitRef.current);
      window.clearTimeout(leadRef.current);
      window.clearTimeout(rebase);
    };
  }, [active, resetKey, layoutKey, reduceMotion, detached, rowRefs, scrollRef, rowStarts]);

  // the reader's hands on the column
  useEffect(() => {
    const cont = scrollRef.current;
    if (!cont) return;

    const detach = () => {
      springRef.current?.spring.stop();
      if (!detachedRef.current) {
        detachedRef.current = true;
        setDetached(true);
      }
      window.clearTimeout(idleRef.current);
      idleRef.current = window.setTimeout(attach, IDLE_RESUME_MS);
    };

    const onPointerDown = (e: PointerEvent) => {
      // middle-button autoscroll, or a press on the scrollbar itself (outside
      // the client box). a plain click on a line is a seek, not a scroll.
      const onBar = e.target === cont && (e.offsetX >= cont.clientWidth || e.offsetY >= cont.clientHeight);
      if (e.button === 1 || onBar) detach();
    };
    const onKey = (e: KeyboardEvent) => {
      if (SCROLL_KEYS.has(e.key)) detach();
    };
    // scrolled the current line back into the middle of the view by hand:
    // that is the reader handing the column back
    const onScroll = () => {
      if (!detachedRef.current) return;
      const el = rowRefs.current?.[activeRef.current];
      if (!el) return;
      const c = cont.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const mid = (r.top + r.bottom) / 2;
      if (mid > c.top + c.height * 0.25 && mid < c.bottom - c.height * 0.25) {
        window.clearTimeout(idleRef.current);
        idleRef.current = window.setTimeout(attach, 400);
      }
    };

    cont.addEventListener("wheel", detach, { passive: true });
    cont.addEventListener("touchstart", detach, { passive: true });
    cont.addEventListener("pointerdown", onPointerDown);
    cont.addEventListener("keydown", onKey);
    cont.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cont.removeEventListener("wheel", detach);
      cont.removeEventListener("touchstart", detach);
      cont.removeEventListener("pointerdown", onPointerDown);
      cont.removeEventListener("keydown", onKey);
      cont.removeEventListener("scroll", onScroll);
    };
    // resetKey: the scroll container only exists once there are rows to show
  }, [resetKey, attach, rowRefs, scrollRef]);

  useEffect(
    () => () => {
      window.clearTimeout(idleRef.current);
      window.clearTimeout(waitRef.current);
      window.clearTimeout(leadRef.current);
      springRef.current?.spring.stop();
    },
    [],
  );

  return { detached, recenter: attach };
}
