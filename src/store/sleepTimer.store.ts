import { create } from "zustand";
import { transportPause } from "../hooks/usePlayerControls";
import { toast } from "./toast.store";

/* Sleep timer, as in Spotify: stop after a number of minutes, or at the end
   of the current track. Not persisted: a timer surviving a restart would
   pause music the next time the app opens. */

export const SLEEP_MINUTES = [5, 10, 15, 30, 45, 60] as const;

type SleepState = {
  /** epoch ms when playback pauses, or null */
  endsAt: number | null;
  /** pause when the current track ends instead of moving on */
  endOfTrack: boolean;
  startMinutes: (minutes: number) => void;
  startEndOfTrack: () => void;
  cancel: () => void;
  /** the track-end handler calls this; true = it stopped playback */
  consumeEndOfTrack: () => boolean;
};

let timer: ReturnType<typeof setTimeout> | null = null;
function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
}

export const useSleepTimer = create<SleepState>()((set, get) => ({
  endsAt: null,
  endOfTrack: false,
  startMinutes: (minutes) => {
    clearTimer();
    const ms = minutes * 60_000;
    timer = setTimeout(() => {
      timer = null;
      set({ endsAt: null });
      transportPause();
      toast("Sleep timer: playback paused");
    }, ms);
    set({ endsAt: Date.now() + ms, endOfTrack: false });
    toast(`Sleep timer set for ${minutes} min`);
  },
  startEndOfTrack: () => {
    clearTimer();
    set({ endsAt: null, endOfTrack: true });
    toast("Music stops at the end of this track");
  },
  cancel: () => {
    clearTimer();
    set({ endsAt: null, endOfTrack: false });
    toast("Sleep timer turned off");
  },
  consumeEndOfTrack: () => {
    if (!get().endOfTrack) return false;
    set({ endOfTrack: false });
    return true;
  },
}));

export function sleepActive(s: Pick<SleepState, "endsAt" | "endOfTrack">): boolean {
  return s.endsAt !== null || s.endOfTrack;
}
