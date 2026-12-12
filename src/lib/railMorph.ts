/* The sidebar's content morphing between its full and folded layouts.

   The two layouts put every icon somewhere else: the full rail has section
   headings, 34px rows and icons on a text edge; the folded rail has 40px
   squares centred in a 64px column and hairlines between groups. Swapping one
   for the other in a frame made every icon jump, and the swap used to land at
   the end of the card's slide, so the fold finished with a jolt.

   The morph, on the same clock and curve as the card's travelling edge
   (Layout, "The sidebar folds and unfolds"):
   - every icon and pinned cover glides from where it was to where it lands,
     as one transform (translate + scale from its top-left corner);
   - what only one layout has (labels, headings, the selection pill, the
     hairlines) fades: the outgoing set quickly and at once, from a frozen
     copy of the old rail laid over the new one, the incoming set a beat later
     so the icons lead.
   Transform and opacity only, as Web Animations: compositor work, nothing
   re-laid out per frame. */

import { RAIL_CLOSE_S, RAIL_EASE_CSS, RAIL_OPEN_S } from "./motion";

const EASE_OUT_CSS = "cubic-bezier(0.23, 1, 0.32, 1)";
/** Outgoing details leave fast and all together. */
const FADE_OUT_MS = 140;
/** Incoming details follow the icons in. */
const FADE_IN_DELAY_MS = { unfold: 90, fold: 40 };
const FADE_IN_MS = { unfold: 200, fold: 180 };

export interface RailSnapshot {
  ghost: HTMLElement;
  icons: Map<string, DOMRect>;
  scrollTop: number;
}

/** The glyph itself (the icon's svg, the cover image), not its wrapper: the
 * wrappers are different widths in the two layouts while the glyphs are
 * nearly the same size, so measuring the wrapper made icons shrink and grow. */
function glyph(el: HTMLElement): HTMLElement {
  return (el.firstElementChild as HTMLElement | null) ?? el;
}

function scroller(nav: HTMLElement): HTMLElement | null {
  return nav.querySelector<HTMLElement>(".ovs-hide");
}

/** Where every icon is now, and a frozen copy of the rail as it looks. */
export function snapshotRail(nav: HTMLElement): RailSnapshot {
  const icons = new Map<string, DOMRect>();
  for (const el of nav.querySelectorAll<HTMLElement>("[data-rail-key]")) {
    icons.set(el.dataset.railKey!, glyph(el).getBoundingClientRect());
  }
  const ghost = nav.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("aria-label");
  for (const el of ghost.querySelectorAll("[id]")) el.removeAttribute("id");
  return { ghost, icons, scrollTop: scroller(nav)?.scrollTop ?? 0 };
}

/** Play the morph from `snap` into the rail now rendered in `nav`. */
export function playRailMorph(snap: RailSnapshot, nav: HTMLElement, unfolding: boolean): Animation[] {
  const parent = nav.parentElement;
  if (!parent || typeof nav.animate !== "function") return [];
  const ms = (unfolding ? RAIL_OPEN_S : RAIL_CLOSE_S) * 1000;
  const anims: Animation[] = [];

  // the old rail, frozen, over the new one: its labels, headings and pill
  // fade out where they were; its icons are hidden, the live ones travel
  const { ghost } = snap;
  ghost.classList.add("rail-ghost");
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const navBox = nav.getBoundingClientRect();
  const parentBox = parent.getBoundingClientRect();
  Object.assign(ghost.style, {
    position: "absolute",
    left: `${navBox.left - parentBox.left}px`,
    top: `${navBox.top - parentBox.top}px`,
    height: `${navBox.height}px`,
    pointerEvents: "none",
    zIndex: "1",
  });
  parent.appendChild(ghost);
  const ghostScroller = scroller(ghost);
  if (ghostScroller) ghostScroller.scrollTop = snap.scrollTop;
  const out = ghost.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: FADE_OUT_MS,
    easing: EASE_OUT_CSS,
    fill: "forwards",
  });
  anims.push(out);

  // every icon from where it was. Read all the new boxes before writing any
  // transform, so the whole rail costs one layout
  const keyed = [...nav.querySelectorAll<HTMLElement>("[data-rail-key]")];
  const live = keyed.map(glyph);
  const boxes = live.map((el) => el.getBoundingClientRect());
  live.forEach((el, i) => {
    const from = snap.icons.get(keyed[i].dataset.railKey!);
    const to = boxes[i];
    if (!from || !to.width) {
      // new in this layout (a folder's playlists, say): it fades in with the rest
      anims.push(el.animate([{ opacity: 0 }, { opacity: 1 }], fadeIn(unfolding)));
      return;
    }
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    const sc = from.width / to.width;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(sc - 1) < 0.01) return;
    // the origin is set on the element, never in keyframes (that would take
    // the animation off the compositor)
    el.style.transformOrigin = "0 0";
    anims.push(
      el.animate(
        [{ transform: `translate(${dx}px, ${dy}px) scale(${sc})` }, { transform: "none" }],
        { duration: ms, easing: RAIL_EASE_CSS },
      ),
    );
  });

  // what only the new layout has arrives a beat behind the icons
  for (const el of nav.querySelectorAll<HTMLElement>("[data-rail-fade]")) {
    anims.push(el.animate([{ opacity: 0 }, { opacity: 1 }], fadeIn(unfolding)));
  }

  Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => {
    ghost.remove();
    for (const el of live) el.style.transformOrigin = "";
  });
  return anims;
}

function fadeIn(unfolding: boolean): KeyframeAnimationOptions {
  const key = unfolding ? "unfold" : "fold";
  return { duration: FADE_IN_MS[key], delay: FADE_IN_DELAY_MS[key], easing: EASE_OUT_CSS, fill: "backwards" };
}
