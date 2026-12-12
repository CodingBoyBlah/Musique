import { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Devices } from "@/lib/icons";
import { useDevices } from "../../hooks/useDevices";
import { EASE_OUT, PRESS } from "../../lib/motion";
import { Transport } from "./player/Transport";
import { NowPlayingBlock } from "./player/NowPlayingBlock";
import { RightControls } from "./player/RightControls";
import { usePrefsStore } from "../../store/prefs.store";

/* What the bar has room for, from its own width (not the window's: the side
   rail and the sidebar both eat into it). Things leave in order of how much
   they're missed: the inline volume slider folds into its button first, then
   the full-screen button (the sleeve still opens it), then shuffle / repeat,
   then the ⋯ menu. Transport, the now-playing block, lyrics, queue, devices
   and volume always stay. */
type Fit = { inlineVolume: boolean; fullscreen: boolean; modes: boolean; more: boolean; centred: boolean };
const fitFor = (w: number): Fit => ({
  // the dock centres the LCD only when it can do so without starving it:
  // equal side columns cost the LCD the difference between the two sides
  centred: w >= 1100,
  inlineVolume: w >= 800,
  fullscreen: w >= 640,
  modes: w >= 560,
  more: w >= 500,
});
const sameFit = (a: Fit, b: Fit) =>
  a.inlineVolume === b.inlineVolume && a.fullscreen === b.fullscreen && a.modes === b.modes && a.more === b.more &&
  a.centred === b.centred;

/* The player bar, after the Music app on macOS: one floating capsule, with
   transport on the left, the now-playing "LCD" in the centre and the views,
   devices and volume on the right.

   This file is only the container - the frame, the fit, and the "listening
   on" banner. The pieces (player/Transport, player/NowPlayingBlock with
   player/Scrubber, player/RightControls) don't know whether they sit in a
   floating island, a full-width dock or the immersive view, so switching
   container style only has to change this file.

   `immersive` means the bar floats on the immersive backdrop rather than in
   the app card: no sleeve (it already fills the screen behind), and the same
   translucent shade as the lyrics card so the two read as one set of
   surfaces over the artwork. */
export function PlayerBar({ immersive = false }: { immersive?: boolean }) {
  const { activeDevice, isRemotePlayback, toggleDevices } = useDevices();
  // Settings -> Appearance: floating island or full-width dock (never in immersive)
  const style = usePrefsStore((s) => (immersive ? "island" : s.playerStyle));

  const barRef = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<Fit>(() => fitFor(900));

  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w === undefined) return;
      const next = fitFor(w);
      setFit((prev) => (sameFit(prev, next) ? prev : next));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div className="pb-column" data-immersive={immersive || undefined} data-style={style}>
      {/* Listening on another device. Rises out of the bar and fades in -
          compositor-only, the column is pinned to the bottom so nothing is
          pushed. Leaves the way it came, quicker. */}
      <AnimatePresence>
        {isRemotePlayback && activeDevice && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 8, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.14, ease: EASE_OUT } }}
            transition={{ duration: 0.22, ease: EASE_OUT }}
            whileTap={PRESS}
            onClick={toggleDevices}
            data-devices-trigger="true"
            aria-label={`Listening on ${activeDevice.name}. Change device`}
            className="pb-remote glass-solid-fallback focus-ring t-caption"
          >
            <Devices size={13} strokeWidth={2} active style={{ color: "var(--color-accent-hover)" }} />
            <span>Listening on <strong style={{ fontWeight: 600 }}>{activeDevice.name}</strong></span>
          </motion.button>
        )}
      </AnimatePresence>

      <div
        ref={barRef}
        className={immersive ? "pb-bar" : "pb-bar glass-solid-fallback"}
        data-immersive={immersive || undefined}
        data-style={style}
        data-centred={fit.centred || undefined}
      >
        <Transport showModes={fit.modes} />
        <NowPlayingBlock immersive={immersive} showMore={fit.more} />
        <RightControls immersive={immersive} inlineVolume={fit.inlineVolume} showFullscreen={fit.fullscreen} />
      </div>
    </div>
  );
}
