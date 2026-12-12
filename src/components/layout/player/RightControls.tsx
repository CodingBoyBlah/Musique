import { memo } from "react";
import { Lyrics, Queue, Devices, Maximize2 } from "@/lib/icons";
import { usePlayerStore } from "../../../store/player.store";
import { useIsApple } from "../../../hooks/useProvider";
import { isEpisodeId } from "../../../utils/episode";
import { isMac } from "../../../lib/platform";
import { Tooltip } from "../../ui/Tooltip";
import { SpeedControl } from "../../ui/SpeedControl";
import { SleepTimerControl } from "../../ui/SleepTimerControl";
import { PlayerButton } from "./PlayerButton";
import { VolumeControl } from "./Volume";

export const IMMERSIVE_SHORTCUT = isMac ? "⇧⌘F" : "Ctrl+Shift+F";

/* One size and one rendered stroke (~1.6px) for every secondary glyph on the
   bar, so lyrics, queue, devices and volume read as a set and none of them
   outweighs shuffle / repeat. Full screen's arrows span the whole grid, so
   it's drawn smaller to sit at the same optical size. */
const GLYPH = { size: 20, strokeWidth: 1.9 } as const;

/* The right of the bar: the views (lyrics, queue), then where the sound goes
   (devices) and how loud (volume), and full screen at the far edge.

   In the immersive view the views are dropped: lyrics already fill the
   screen, the queue rail is underneath the overlay, and it has its own exit. */
export const RightControls = memo(function RightControls({
  immersive,
  inlineVolume,
  showFullscreen,
}: {
  immersive: boolean;
  inlineVolume: boolean;
  showFullscreen: boolean;
}) {
  const hasTrack = usePlayerStore((s) => s.currentTrack !== null);
  const isEpisode = usePlayerStore((s) => isEpisodeId(s.currentId));
  const lyricsOpen = usePlayerStore((s) => s.lyricsOpen);
  const queueOpen = usePlayerStore((s) => s.queueOpen);
  const toggleLyrics = usePlayerStore((s) => s.toggleLyrics);
  const toggleQueue = usePlayerStore((s) => s.toggleQueue);
  const setImmersiveOpen = usePlayerStore((s) => s.setImmersiveOpen);
  const activeDevice = usePlayerStore((s) => s.activeDevice);
  const isRemotePlayback = usePlayerStore((s) => s.isRemotePlayback);
  const devicesOpen = usePlayerStore((s) => s.devicesOpen);
  const toggleDevices = usePlayerStore((s) => s.toggleDevices);
  // Connect devices are Spotify's
  const isAppleAccount = useIsApple();

  return (
    <div className="pb-right">
      {isEpisode && !isRemotePlayback && <SpeedControl compact />}

      {!immersive && (
        <div className="pb-group">
          <Tooltip label={!hasTrack ? "Play something to see lyrics" : lyricsOpen ? "Hide lyrics" : "Lyrics"}>
            <PlayerButton label="Lyrics" toggle on={lyricsOpen} disabled={!hasTrack} onClick={toggleLyrics}>
              <Lyrics {...GLYPH} active={lyricsOpen} />
            </PlayerButton>
          </Tooltip>
          <Tooltip label={queueOpen ? "Hide queue" : "Queue"}>
            <PlayerButton label="Queue" toggle on={queueOpen} onClick={toggleQueue}>
              <Queue {...GLYPH} active={queueOpen} />
            </PlayerButton>
          </Tooltip>
        </div>
      )}

      <div className="pb-group">
        {!immersive && hasTrack && !isRemotePlayback && <SleepTimerControl glyph={GLYPH} />}
        {!isAppleAccount && (
          <Tooltip label={isRemotePlayback && activeDevice ? `Playing on ${activeDevice.name}` : devicesOpen ? "Hide devices" : "Devices"} align="end">
            <PlayerButton
              label="Devices"
              on={devicesOpen || isRemotePlayback}
              aria-expanded={devicesOpen}
              data-devices-trigger="true"
              data-remote={isRemotePlayback || undefined}
              onClick={toggleDevices}
            >
              <Devices {...GLYPH} active={devicesOpen || isRemotePlayback} />
            </PlayerButton>
          </Tooltip>
        )}
        <VolumeControl inline={inlineVolume} />
        {/* last, at the far edge: it leaves the bar altogether */}
        {!immersive && showFullscreen && (
          <Tooltip label={hasTrack ? `Full screen (${IMMERSIVE_SHORTCUT})` : "Play something to go full screen"} align="end">
            <PlayerButton label="Full screen" disabled={!hasTrack} onClick={() => setImmersiveOpen(true)}>
              <Maximize2 size={17} strokeWidth={2.2} />
            </PlayerButton>
          </Tooltip>
        )}
      </div>
    </div>
  );
});
