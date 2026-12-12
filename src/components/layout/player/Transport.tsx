import { memo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useShallow } from "zustand/react/shallow";
import { Play, Pause, Backward, Forward, Shuffle, Repeat, Repeat1, Sparkles } from "@/lib/icons";
import { usePlayerStore } from "../../../store/player.store";
import { useQueueStore, smartShuffleAvailable } from "../../../store/queue.store";
import { useJamStore } from "../../../store/jam.store";
import { usePlayerControls } from "../../../hooks/usePlayerControls";
import { isEpisodeId } from "../../../utils/episode";
import { EASE_OUT } from "../../../lib/motion";
import { Tooltip } from "../../ui/Tooltip";
import { SkipSeconds } from "../../ui/SpeedControl";
import { PlayerButton } from "./PlayerButton";

/* Play / pause: the glyph swap the bar has always had - the outgoing glyph
   shrinks and blurs away while the new one springs up out of a blur, so the
   change reads as one shape turning into the other. Kept as it was by
   request. The button itself only squashes on the press (.btn-icon). */
function PlayPause({ playing, onClick, large }: { playing: boolean; onClick: () => void; large?: boolean }) {
  // the play glyph outweighs the skips beside it, as the main action should
  const g = large ? 36 : 28;
  return (
    <PlayerButton label={playing ? "Pause" : "Play"} primary size={large ? 60 : 40} onClick={onClick}>
      <AnimatePresence initial={false}>
        <motion.span
          key={playing ? "pause" : "play"}
          initial={{ opacity: 0, scale: 0.5, filter: "blur(6px)" }}
          animate={{
            opacity: 1, scale: 1, filter: "blur(0px)",
            transition: {
              scale: { type: "spring", stiffness: 520, damping: 20 },
              opacity: { duration: 0.16, ease: EASE_OUT },
              filter: { duration: 0.2, ease: EASE_OUT },
            },
          }}
          exit={{ opacity: 0, scale: 0.5, filter: "blur(6px)", transition: { duration: 0.14, ease: EASE_OUT } }}
          style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}
        >
          {playing
            ? <Pause size={large ? g : 26} strokeWidth={1.2} fill="currentColor" />
            : <Play size={g} strokeWidth={1.2} fill="currentColor" style={{ marginLeft: large ? 3 : 2 }} />}
        </motion.span>
      </AnimatePresence>
    </PlayerButton>
  );
}

/* The left of the bar, as on the Mac: shuffle, back, play, forward, repeat.
   Back / play / forward are big, heavy, solid glyphs; shuffle and repeat are
   small and sit back until they're on. Podcasts swap shuffle / repeat for
   the 15s / 30s skips. `showModes` drops the outer pair on a narrow bar.
   `large` is the immersive view's classic deck: the same row, sized up to sit
   under a big cover instead of inside a 60px bar. */
export const Transport = memo(function Transport({ showModes, large = false }: { showModes: boolean; large?: boolean }) {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const isEpisode = usePlayerStore((s) => isEpisodeId(s.currentId));
  const isRemotePlayback = usePlayerStore((s) => s.isRemotePlayback);
  const { togglePlay, next, prev, seek } = usePlayerControls();

  const { localShuffle, localSmart, contextUri, localRepeat, toggleShuffle, cycleRepeat } = useQueueStore(
    useShallow((s) => ({
      localShuffle: s.shuffle,
      localSmart: s.smart,
      contextUri: s.contextUri,
      localRepeat: s.repeat,
      toggleShuffle: s.toggleShuffle,
      cycleRepeat: s.cycleRepeat,
    })),
  );
  // while another device plays, the buttons mirror (and drive) its state
  const remoteShuffle = usePlayerStore((s) => s.remoteShuffle);
  const remoteRepeat = usePlayerStore((s) => s.remoteRepeat);
  // in a jam they mirror the jam's, which spotify holds
  const jam = useJamStore(useShallow((s) => (s.session && s.connect
    ? { shuffle: s.connect.shuffle, repeat: s.connect.repeat_track ? "one" as const : s.connect.repeat_context ? "all" as const : "none" as const }
    : null)));
  const shuffle = jam ? jam.shuffle : isRemotePlayback ? remoteShuffle : localShuffle;
  const repeat = jam
    ? jam.repeat
    : isRemotePlayback
      ? (remoteRepeat === "track" ? "one" : remoteRepeat === "context" ? "all" : "none")
      : localRepeat;

  // Smart Shuffle is this player's own queue; jams and other devices don't have it
  const smart = !jam && !isRemotePlayback && localSmart;
  const smartNext = !jam && !isRemotePlayback && shuffle && !smart && smartShuffleAvailable(contextUri);
  const shuffleLabel = smart
    ? "Smart Shuffle on"
    : shuffle
      ? smartNext ? "Shuffle on (click for Smart Shuffle)" : "Shuffle on"
      : "Shuffle off";

  const RepeatIcon = repeat === "one" ? Repeat1 : Repeat;
  const repeatLabel = repeat === "one" ? "Repeat one" : repeat === "all" ? "Repeat all" : "Repeat off";

  const back15 = () => seek(Math.max(0, usePlayerStore.getState().positionMs - 15_000));
  const fwd30 = () => {
    const s = usePlayerStore.getState();
    seek(Math.min(s.durationMs || Infinity, s.positionMs + 30_000));
  };

  const skip = large ? 36 : 24;
  const btn = large ? 52 : undefined;
  const mode = large ? 44 : undefined;

  return (
    <div className="pb-transport" data-large={large || undefined}>
      {showModes && (isEpisode ? (
        <Tooltip label="Back 15 seconds">
          <PlayerButton label="Back 15 seconds" size={mode} onClick={back15}>
            <SkipSeconds seconds={15} back />
          </PlayerButton>
        </Tooltip>
      ) : (
        <Tooltip label={shuffleLabel}>
          <PlayerButton label={smart ? "Smart Shuffle" : "Shuffle"} toggle on={shuffle} size={mode} onClick={toggleShuffle} data-smart={smart || undefined}>
            <Shuffle size={large ? 20 : 18} strokeWidth={2.2} />
            {smart && (
              <Sparkles
                size={large ? 10 : 9}
                strokeWidth={2.4}
                aria-hidden
                style={{ position: "absolute", top: large ? 6 : 5, right: large ? 6 : 5, color: "var(--color-accent)" }}
              />
            )}
          </PlayerButton>
        </Tooltip>
      ))}

      <Tooltip label="Previous">
        <PlayerButton label="Previous" className="pb-skip" size={btn} onClick={prev}>
          <Backward size={skip} strokeWidth={1.4} fill="currentColor" />
        </PlayerButton>
      </Tooltip>

      <Tooltip label={isPlaying ? "Pause" : "Play"}>
        <PlayPause playing={isPlaying} onClick={togglePlay} large={large} />
      </Tooltip>

      <Tooltip label="Next">
        <PlayerButton label="Next" className="pb-skip" size={btn} onClick={next}>
          <Forward size={skip} strokeWidth={1.4} fill="currentColor" />
        </PlayerButton>
      </Tooltip>

      {showModes && (isEpisode ? (
        <Tooltip label="Forward 30 seconds">
          <PlayerButton label="Forward 30 seconds" size={mode} onClick={fwd30}>
            <SkipSeconds seconds={30} />
          </PlayerButton>
        </Tooltip>
      ) : (
        <Tooltip label={repeatLabel}>
          <PlayerButton label={repeatLabel} toggle on={repeat !== "none"} size={mode} onClick={cycleRepeat}>
            <RepeatIcon size={large ? 20 : 18} strokeWidth={2.2} />
          </PlayerButton>
        </Tooltip>
      ))}
    </div>
  );
});
