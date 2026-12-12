import { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Volume2, Volume1, VolumeX } from "@/lib/icons";
import { usePlayerStore } from "../../../store/player.store";
import { setVolume as apiSetVolume, setMuted as apiSetMuted } from "../../../api/playback";
import { remoteSetVolume } from "../../../api/connect";
import { EASE_OUT } from "../../../lib/motion";
import { Tooltip } from "../../ui/Tooltip";
import { PlayerButton } from "./PlayerButton";

/* The volume popover, for bars too narrow to hold the inline slider.

   It opens on hover (and on keyboard focus) and closes shortly after the
   pointer leaves, so reaching for the level is one motion; the button itself
   mutes, the same as the inline one. Inside is the bar's own slider stood on
   end: a 3px rail, a soft white fill and a round thumb, the same colours and
   weights as the inline range. Nothing stretches: the thumb travels inside
   the rail's ends, so it can never leave the panel. */
const RAIL_H = 104;
const THUMB = 12;
const VOL_STEP = 5;
const clampVol = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

function VolumeSlider({
  volume, muted, onVolume, onToggleMute,
}: {
  volume: number;
  muted: boolean;
  onVolume: (v: number) => void;
  onToggleMute: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const rectRef = useRef<DOMRect | null>(null);
  const shown = muted ? 0 : volume;
  // the thumb's centre runs from THUMB/2 to RAIL_H - THUMB/2; the fill meets it
  const travel = RAIL_H - THUMB;
  const centre = THUMB / 2 + (travel * shown) / 100;

  function track(clientY: number) {
    const r = rectRef.current;
    if (!r) return;
    const v = clampVol(((r.bottom - THUMB / 2 - clientY) / travel) * 100);
    if (v !== shown) onVolume(v);
  }

  function release() {
    rectRef.current = null;
    setDragging(false);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    let next: number | null = null;
    if (e.key === "ArrowUp" || e.key === "ArrowRight") next = shown + VOL_STEP;
    else if (e.key === "ArrowDown" || e.key === "ArrowLeft") next = shown - VOL_STEP;
    else if (e.key === "PageUp") next = shown + 10;
    else if (e.key === "PageDown") next = shown - 10;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = 100;
    else if (e.key.toLowerCase() === "m") {
      e.preventDefault();
      onToggleMute();
      return;
    }
    if (next === null) return;
    e.preventDefault();
    onVolume(clampVol(next));
  }

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Volume"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={shown}
      aria-valuetext={muted ? "Muted" : `${volume}%`}
      className="vol-v focus-ring"
      data-dragging={dragging || undefined}
      style={{ height: RAIL_H }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        rectRef.current = e.currentTarget.getBoundingClientRect();
        setDragging(true);
        track(e.clientY);
      }}
      onPointerMove={(e) => { if (rectRef.current) track(e.clientY); }}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onKeyDown={onKeyDown}
    >
      <div className="vol-v-rail">
        <div className="vol-v-fill" style={{ transform: `scaleY(${centre / RAIL_H})` }} />
      </div>
      <div className="vol-v-thumb" style={{ transform: `translate(-50%, ${-(centre - THUMB / 2)}px)` }} />
    </div>
  );
}

function VolumePopover({
  volume, muted, onVolume, onToggleMute,
}: {
  volume: number;
  muted: boolean;
  onVolume: (v: number) => void;
  onToggleMute: () => void;
}) {
  return (
    <motion.div
      className="vol-pop"
      role="group"
      aria-label="Volume"
      // grows out of the button beneath it; leaves quicker than it came
      initial={{ opacity: 0, scale: 0.96, y: 4 }}
      animate={{ opacity: 1, scale: 1, y: 0, transition: { duration: 0.16, ease: EASE_OUT } }}
      exit={{ opacity: 0, scale: 0.97, y: 2, transition: { duration: 0.12, ease: EASE_OUT } }}
      style={{ x: "-50%" }}
    >
      <div className="vol-pop-panel glass-solid-fallback">
        <span className="vol-pop-value tnum" aria-hidden>{muted ? "Muted" : volume}</span>
        <VolumeSlider volume={volume} muted={muted} onVolume={onVolume} onToggleMute={onToggleMute} />
      </div>
    </motion.div>
  );
}

/* Volume, at the right of the bar as on the Mac.

   The button always mutes. With room, the slider sits inline beside it; on a
   narrower bar it folds away and appears above the button on hover instead.
   The wheel over either nudges the level. */
export function VolumeControl({ inline }: { inline: boolean }) {
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const storeSetVolume = usePlayerStore((s) => s.setVolume);
  const storeSetMuted = usePlayerStore((s) => s.setMuted);

  const [popOpen, setPopOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const open = () => { cancelClose(); setPopOpen(true); };
  // a short grace, so a pointer crossing the gap to the panel doesn't drop it
  const closeSoon = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => setPopOpen(false), 160);
  };
  useEffect(() => cancelClose, []);

  useEffect(() => {
    if (!popOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      // on document, so stopping it here keeps Immersive from also closing
      e.stopPropagation();
      setPopOpen(false);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [popOpen]);

  // the bar grew wide enough for the slider: the popover has nothing to do
  useEffect(() => {
    if (inline && popOpen) setPopOpen(false);
  }, [inline, popOpen]);

  // any change of level, from either slider, the wheel or keys. Raising it
  // from muted unmutes, as turning a knob up would
  function applyVolume(v: number) {
    storeSetVolume(v);
    const st = usePlayerStore.getState();
    if (st.muted && v > 0) {
      storeSetMuted(false);
      if (!st.isRemotePlayback) apiSetMuted(false).catch(() => {});
    }
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => {
      if (usePlayerStore.getState().isRemotePlayback) remoteSetVolume(v).catch(() => {});
      else apiSetVolume(v).catch(() => {});
    }, 80);
  }

  const applyRef = useRef(applyVolume);
  applyRef.current = applyVolume;
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return; // that's zoom
      e.preventDefault();
      const st = usePlayerStore.getState();
      const cur = st.muted ? 0 : st.volume;
      applyRef.current(clampVol(cur + (e.deltaY < 0 ? VOL_STEP : -VOL_STEP)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  function toggleMute() {
    const next = !usePlayerStore.getState().muted;
    storeSetMuted(next);
    if (usePlayerStore.getState().isRemotePlayback) remoteSetVolume(next ? 0 : volume).catch(() => {});
    else apiSetMuted(next).catch(() => {});
  }

  const Icon = (muted || volume === 0) ? VolumeX : volume < 50 ? Volume1 : Volume2;
  const button = (
    <PlayerButton label={muted ? "Unmute" : "Mute"} onClick={toggleMute}>
      <Icon size={20} strokeWidth={1.9} />
    </PlayerButton>
  );

  return (
    <div
      ref={wrapRef}
      className="pb-volume"
      // hover is a mouse thing: a tap on a touchscreen only mutes
      onPointerEnter={(e) => { if (!inline && e.pointerType !== "touch") open(); }}
      onPointerLeave={(e) => { if (!inline && e.pointerType !== "touch") closeSoon(); }}
      onFocus={() => { if (!inline) open(); }}
      onBlur={(e) => {
        if (!inline && !e.currentTarget.contains(e.relatedTarget as Node | null)) closeSoon();
      }}
    >
      {inline ? <Tooltip label={muted ? "Unmute" : "Mute"}>{button}</Tooltip> : button}
      {inline && (
        <input
          className="vol"
          aria-label="Volume"
          aria-valuetext={muted ? "Muted" : `${volume}%`}
          type="range" min={0} max={100}
          value={muted ? 0 : volume}
          onChange={(e) => applyVolume(Number(e.target.value))}
          style={{ ["--vol" as string]: `${muted ? 0 : volume}%` } as React.CSSProperties}
        />
      )}
      <AnimatePresence>
        {!inline && popOpen && (
          <VolumePopover volume={volume} muted={muted} onVolume={applyVolume} onToggleMute={toggleMute} />
        )}
      </AnimatePresence>
    </div>
  );
}
