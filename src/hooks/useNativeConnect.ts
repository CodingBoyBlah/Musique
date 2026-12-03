import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { getTracksMetadata } from "../api/internal";
import { playTrack, resumeOrPlay, setVolume } from "../api/playback";
import { followNativeQueue, nativeHostEnqueue, nativeJamCommand, nativeSetQueue, type NativeJamMsg } from "../lib/jam";
import { nativeHost } from "../store/jam.store";
import { usePlayerStore } from "../store/player.store";
import { useQueueStore } from "../store/queue.store";
import { transportNext, transportPrev } from "./usePlayerControls";

/* What another Spotify app asked the native engine's Connect device to do.
   Pause, resume and seek are carried out in Rust; anything that changes what
   plays arrives here, because the interface owns the queue. In a Jam the
   commands come from social-connect: a guest's lib/jam.ts keeps the Jam's
   queue; a host's are guests' edits to the app's own, which the device
   publishes back. */
type NativeConnect = NativeJamMsg | { action: "volume"; level: number };

async function startFromRemote(trackId: string, queue: string[], contextUri: string | null, positionMs: number, paused: boolean) {
  // the requested track first, then what the other app had queued after it
  const after = queue.slice(queue.indexOf(trackId) + 1).filter((id) => id !== trackId).slice(0, 49);
  const tracks = await getTracksMetadata([trackId, ...after]);
  if (!tracks.length) return;
  const first = useQueueStore.getState().playContext(tracks, 0, null, contextUri);
  if (!first) return;
  const player = usePlayerStore.getState();
  player.setCurrentTrack(first);
  player.setPosition(positionMs);
  player.setPlaying(!paused);
  // a paused handover only loads the song; play picks it up at this position
  if (!paused) await resumeOrPlay(first.id, positionMs);
}

async function handle(msg: NativeConnect) {
  if (msg.action !== "volume" && nativeJamCommand(msg)) return;
  switch (msg.action) {
    case "transfer":
    case "play":
      if (msg.track_id) await startFromRemote(msg.track_id, msg.queue, msg.context_uri, msg.position_ms, msg.paused);
      break;
    case "next":
      transportNext();
      break;
    case "prev":
      transportPrev();
      break;
    case "queue": {
      const [track] = await getTracksMetadata([msg.track_id]);
      if (!track) break;
      // a guest's add to the jam hosted here keeps who added it
      if (nativeHost()) nativeHostEnqueue(track, msg.queued_by ?? null);
      else useQueueStore.getState().enqueue(track);
      break;
    }
    case "set_queue":
      // what comes next, as the other app edited the published part of it
      await nativeSetQueue(msg.tracks, msg.queue_revision);
      break;
    case "skip_to": {
      const q = useQueueStore.getState();
      const at = q.queue.findIndex((t) => t.id === msg.track_id);
      const track = at >= 0 ? q.queue[at] : (await getTracksMetadata([msg.track_id]))[0];
      if (!track) break;
      if (at >= 0) q.setQueue(q.queue.slice(at + 1));
      usePlayerStore.getState().setCurrentTrack(track);
      await playTrack(track.id);
      break;
    }
    case "state":
      // the player already did it; only a jam keeps a clock of its own
      break;
    case "options": {
      const q = useQueueStore.getState();
      if (typeof msg.shuffle === "boolean" && msg.shuffle !== q.shuffle) q.toggleShuffle();
      const want =
        msg.repeat_track === true ? "one" : msg.repeat_context === true ? "all" : msg.repeat_context === false || msg.repeat_track === false ? "none" : null;
      // the store only cycles none -> all -> one
      for (let i = 0; want && i < 3 && useQueueStore.getState().repeat !== want; i++) useQueueStore.getState().cycleRepeat();
      break;
    }
    case "volume":
      usePlayerStore.getState().setVolume(msg.level);
      await setVolume(msg.level);
      break;
  }
}

/** Follow the native engine's Spotify Connect device (see `src-tauri/src/native/connect.rs`). */
export function useNativeConnect() {
  // the device publishes the app's queue (only while the native engine plays)
  useEffect(() => followNativeQueue(), []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let gone = false;
    listen<NativeConnect>("native:connect", (e) => {
      handle(e.payload).catch((err) => console.error("[native connect]", err));
    }).then((u) => {
      if (gone) u();
      else unlisten = u;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);
}
