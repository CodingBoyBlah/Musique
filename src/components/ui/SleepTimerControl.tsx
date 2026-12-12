import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Check, Moon } from "@/lib/icons";
import { EASE_OUT } from "../../lib/motion";
import { SLEEP_MINUTES, sleepActive, useSleepTimer } from "../../store/sleepTimer.store";
import { Tooltip } from "./Tooltip";
import { PlayerButton } from "../layout/player/PlayerButton";

function remaining(endsAt: number): string {
  const s = Math.max(0, Math.round((endsAt - Date.now()) / 1000));
  const m = Math.floor(s / 60);
  return m >= 1 ? `${m} min` : `${s}s`;
}

/* Sleep timer, from the player bar: a moon that opens a short list above it.
   Lit while a timer is set; its tooltip says how long is left. */
export function SleepTimerControl({ glyph }: { glyph: { size: number; strokeWidth: number } }) {
  const endsAt = useSleepTimer((s) => s.endsAt);
  const endOfTrack = useSleepTimer((s) => s.endOfTrack);
  const { startMinutes, startEndOfTrack, cancel } = useSleepTimer.getState();
  const active = sleepActive({ endsAt, endOfTrack });
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  // the countdown label only matters while the menu is open or hovered
  useEffect(() => {
    if (!open || endsAt === null) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [open, endsAt]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = endOfTrack
    ? "Sleep timer: end of track"
    : endsAt !== null
      ? `Sleep timer: ${remaining(endsAt)} left`
      : "Sleep timer";

  const choose = (fn: () => void) => () => {
    fn();
    setOpen(false);
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <Tooltip label={label} align="end">
        <PlayerButton label="Sleep timer" toggle on={active} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Moon {...glyph} active={active} />
        </PlayerButton>
      </Tooltip>
      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            initial={{ opacity: 0, y: 6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98, transition: { duration: 0.1 } }}
            transition={{ duration: 0.16, ease: EASE_OUT }}
            className="glass-solid-fallback"
            style={{
              position: "absolute",
              bottom: "calc(100% + 10px)",
              right: -8,
              transformOrigin: "bottom right",
              zIndex: 60,
              padding: 5,
              borderRadius: 12,
              background: "var(--color-popover)",
              border: "1px solid rgba(255,255,255,0.12)",
              boxShadow: "0 16px 40px rgba(0,0,0,0.5)",
              minWidth: 196,
            }}
          >
            <div style={{ padding: "5px 10px 6px", fontSize: 10.5, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--color-text-dim)" }}>
              {active ? label : "Stop audio in"}
            </div>
            {SLEEP_MINUTES.map((m) => (
              <MenuRow key={m} label={m === 60 ? "1 hour" : `${m} minutes`} onClick={choose(() => startMinutes(m))} />
            ))}
            <MenuRow label="End of track" checked={endOfTrack} onClick={choose(startEndOfTrack)} />
            {active && <MenuRow label="Turn off timer" danger onClick={choose(cancel)} />}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function MenuRow({ label, checked, danger, onClick }: { label: string; checked?: boolean; danger?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      className="row-btn"
      onClick={onClick}
      style={{
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        padding: "7px 10px",
        borderRadius: 8,
        border: "none",
        background: checked ? "rgba(255,255,255,0.08)" : "transparent",
        color: danger ? "var(--color-danger, #ff6b6b)" : checked ? "var(--color-text-hi)" : "var(--color-text)",
        fontSize: 13,
        fontWeight: checked ? 700 : 500,
        cursor: "pointer",
        textAlign: "left",
      }}
    >
      <span>{label}</span>
      {checked && <Check size={13} strokeWidth={2.6} style={{ color: "var(--color-accent)" }} />}
    </button>
  );
}
