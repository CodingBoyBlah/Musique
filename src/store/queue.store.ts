import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dedupedStorage } from "../lib/persistStorage";
import type { TrackItem } from "../types/spotify";
import { usePlayerStore } from "./player.store";
import { remoteAddToQueue, remoteSetShuffle, remoteSetRepeat, type RemoteRepeat } from "../api/connect";
import { toast } from "./toast.store";
import { jamRole, nativeHost } from "./jam.store";
import { jamCycleRepeat, jamEnqueue, jamToggleShuffle, nativeHostEnqueue } from "../lib/jam";

const PERSIST_CAP = 1000;

// Liked Songs as a context. Spotify's own uri for it embeds the username, which
// only the backend session knows, so the backend swaps this for the real one.
export const LIKED_SONGS_URI = "spotify:collection:tracks";

type Repeat = "none" | "one" | "all";

/* Songs queued by hand play before the rest of the context, the way they do
   in Spotify: they sit at the front of `queue` as one block, flagged
   `queued`. Everything after the block comes from the context (or radio). */
export type QueueEntry = TrackItem & {
  queued?: true;
  // mixed in by Smart Shuffle: a recommendation, not part of the context
  smart?: true;
};

/** How many entries at the front of the queue were queued by hand. */
export function queuedCount(queue: readonly QueueEntry[]): number {
  let n = 0;
  while (n < queue.length && queue[n].queued) n++;
  return n;
}

function shuffled<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

interface QueueStore {
  queue:         QueueEntry[];
  history:       TrackItem[];
  contextTracks: TrackItem[];     // full ordered list of the current play context
  contextId:     string | null;   // id of the playlist/album/etc playing right now
  // the same context as a Spotify uri (spotify:playlist:..., spotify:album:...),
  // sent with each play so the listen shows under it in Spotify's Recents.
  // null for the app's own contexts (search, radio, made for you...)
  contextUri:    string | null;
  shuffle:       boolean;
  // Smart Shuffle: shuffle with recommendations mixed in (shuffle stays on)
  smart:         boolean;
  repeat:        Repeat;

  enqueue:       (track: TrackItem) => void;
  appendTracks:  (tracks: TrackItem[]) => void;
  playNext:      (track: TrackItem) => void;
  removeAt:      (idx: number) => void;
  reorder:       (from: number, to: number) => void;
  // replace the upcoming order wholesale (live drag-to-reorder in the queue)
  setQueue:      (queue: TrackItem[]) => void;
  clearQueue:    () => void;
  clearHistory:  () => void;
  clearAll:      () => void;
  toggleShuffle: () => void;
  cycleRepeat:   () => void;

  
  playContext:         (tracks: TrackItem[], startIndex: number, contextId?: string | null, contextUri?: string | null) => TrackItem | null;
  // same but shuffled - random track first, rest queued in random order
  playContextShuffled: (tracks: TrackItem[], contextId?: string | null, contextUri?: string | null) => TrackItem | null;

  // next track to play (mutates queue/history) null = nothing left.
  advance:  (current: TrackItem | null) => TrackItem | null;
  // track to play when the user hits prev (mutates queue/history)
  previous: (current: TrackItem | null) => TrackItem | null;
  // peek at the next track without consuming it. used for preloading.
  peek:     (current: TrackItem | null) => TrackItem | null;
}

export const useQueueStore = create<QueueStore>()(
  persist(
    (set, get) => ({
      queue:         [],
      history:       [],
      contextTracks: [],
      contextId:     null,
      contextUri:    null,
      shuffle:       false,
      smart:         false,
      repeat:        "none",

      // each queue entry gets its own object, even when the same track is
      // queued twice. the queue panel keys rows by object identity, so two
      // entries sharing one object would share one row (and removing one
      // would animate the other out).
      enqueue: (track) => {
        // in a jam the queue is the jam's, shared with everyone in it
        if (jamRole()) {
          jamEnqueue(track);
          return;
        }
        // hosting on the native engine: this queue is the jam's
        if (nativeHost()) {
          nativeHostEnqueue(track);
          return;
        }
        // another device is playing: the queue that matters is spotify's own
        if (usePlayerStore.getState().isRemotePlayback) {
          remoteAddToQueue(track.id)
            .then(() => toast(`Queued on ${usePlayerStore.getState().activeDevice?.name ?? "device"}`))
            .catch(() => toast.error("Couldn't queue on the remote device"));
          return;
        }
        // after the songs already queued, before the context carries on
        set((s) => {
          const at = queuedCount(s.queue);
          return { queue: [...s.queue.slice(0, at), { ...track, queued: true }, ...s.queue.slice(at)] };
        });
      },

      playContext: (tracks, startIndex, contextId = null, contextUri = null) => {
        const start = tracks[startIndex] ?? null;
        if (!start) return null;
        set({
          contextTracks: tracks,
          contextId,
          contextUri,
          history:       [],
          queue:         tracks.slice(startIndex + 1),
          shuffle:       false,
          smart:         false,
        });
        return start;
      },

      playContextShuffled: (tracks, contextId = null, contextUri = null) => {
        if (tracks.length === 0) return null;
        const order = shuffled(tracks);
        const [start, ...rest] = order;
        set({
          contextTracks: tracks,
          contextId,
          contextUri,
          history:       [],
          queue:         rest,
          shuffle:       true,
          smart:         false,
        });
        return start;
      },

      playNext: (track) => {
        // spotify's jam has one queue, in the order people add to it
        if (jamRole()) {
          jamEnqueue(track);
          return;
        }
        if (nativeHost()) {
          nativeHostEnqueue(track);
          return;
        }
        set((s) => ({ queue: [{ ...track, queued: true }, ...s.queue] }));
      },

      appendTracks: (tracks) =>
        set((s) => {
          const existing = new Set(s.queue.map((t) => t.id));
          const fresh = tracks.filter((t) => !existing.has(t.id));
          return { queue: [...s.queue, ...fresh] };
        }),

      removeAt: (idx) =>
        set((s) => ({ queue: s.queue.filter((_, i) => i !== idx) })),

      reorder: (from, to) =>
        set((s) => {
          const q = [...s.queue];
          const [item] = q.splice(from, 1);
          q.splice(to, 0, item);
          return { queue: q };
        }),

      setQueue: (queue) => set({ queue }),

      clearQueue:   () => set({ queue: [] }),
      clearHistory: () => set({ history: [] }),
      clearAll:     () => set({ queue: [], history: [], contextTracks: [], contextId: null, contextUri: null }),

      toggleShuffle: () => {
        if (jamRole()) {
          jamToggleShuffle();
          return;
        }
        const p = usePlayerStore.getState();
        if (p.isRemotePlayback) {
          const next = !p.remoteShuffle;
          p.setRemoteShuffle(next);
          remoteSetShuffle(next).catch(() => {
            usePlayerStore.getState().setRemoteShuffle(!next);
            toast.error("Couldn't change shuffle on the remote device");
          });
          return;
        }
        const st = get();
        // shuffle -> Smart Shuffle, where Spotify offers it (a context to
        // recommend from)
        if (st.shuffle && !st.smart && smartShuffleAvailable(st.contextUri)) {
          set({ smart: true });
          toast("Smart Shuffle on");
          void fillSmartShuffle();
          return;
        }
        set((s) => {
          // songs queued by hand keep their place and order either way
          const lead = s.queue.slice(0, queuedCount(s.queue));
          if (!s.shuffle) {
            // turning on: shuffle what comes from the context
            return { shuffle: true, queue: [...lead, ...shuffled(s.queue.slice(lead.length))] };
          }
          // turning off: put back original order of whatever's still upcoming
          if (s.contextTracks.length > 0) {
            const currentId = usePlayerStore.getState().currentId;
            const played    = new Set(s.history.map((t) => t.id));
            if (currentId) played.add(currentId);
            const upcoming = s.contextTracks.filter((t) => !played.has(t.id));
            return { shuffle: false, smart: false, queue: [...lead, ...upcoming] };
          }
          return { shuffle: false, smart: false, queue: s.queue.filter((t) => !t.smart) };
        });
      },

      cycleRepeat: () => {
        if (jamRole()) {
          jamCycleRepeat();
          return;
        }
        const p = usePlayerStore.getState();
        if (p.isRemotePlayback) {
          const prev = p.remoteRepeat;
          const next: RemoteRepeat = prev === "off" ? "context" : prev === "context" ? "track" : "off";
          p.setRemoteRepeat(next);
          remoteSetRepeat(next).catch(() => {
            usePlayerStore.getState().setRemoteRepeat(prev);
            toast.error("Couldn't change repeat on the remote device");
          });
          return;
        }
        set((s) => {
          const next: Repeat =
            s.repeat === "none" ? "all" : s.repeat === "all" ? "one" : "none";
          return { repeat: next };
        });
      },

      advance: (current) => {
        const { queue, history, contextTracks, repeat, shuffle } = get();

        if (repeat === "one" && current) return current;

        // normal case: pull the next queued track, push current onto history
        if (queue.length > 0) {
          const [next, ...rest] = queue;
          const newHistory = current ? [...history, current].slice(-50) : history;
          set({ queue: rest, history: newHistory });
          return next;
        }

        // queue empty + repeat all: restart the whole context from the top
        if (repeat === "all" && contextTracks.length > 0) {
          const [next, ...rest] = contextTracks;
          set({ queue: rest, history: current ? [...history, current].slice(-50) : history });
          return next;
        }

        // queue empty: queue should never end!
        // Seamlessly loop context tracks (shuffled or in order)
        if (contextTracks.length > 0) {
          const order = shuffle && contextTracks.length > 1
            ? shuffled(contextTracks)
            : [...contextTracks];
          const [next, ...rest] = order;
          const newHistory = current ? [...history, current].slice(-50) : history;
          set({ queue: rest, history: newHistory });
          return next;
        }

        // fallback: replay from history so music never stops
        if (history.length > 0) {
          const order = shuffled(history);
          const [next, ...rest] = order;
          set({ queue: rest, history: current ? [current] : [] });
          return next;
        }

        return current;
      },

      previous: (current) => {
        const { queue, history } = get();
        if (history.length === 0) return current;

        const newHistory = [...history];
        const prev       = newHistory.pop()!;
        // the song we stepped back from plays again next; a context song goes
        // back after the hand-queued block, as it was before
        const at         = (current as QueueEntry | null)?.queued ? 0 : queuedCount(queue);
        const newQueue   = current ? [...queue.slice(0, at), current, ...queue.slice(at)] : [...queue];

        set({ queue: newQueue, history: newHistory });
        return prev;
      },

      peek: (current) => {
        const { queue, history, contextTracks, repeat } = get();
        if (repeat === "one" && current) return current;
        if (queue.length > 0) return queue[0];
        if (repeat === "all" && contextTracks.length > 0) {
          return contextTracks[0] ?? null;
        }
        if (contextTracks.length > 0) {
          const candidates = contextTracks.filter((t) => t.id !== current?.id);
          return candidates[0] ?? contextTracks[0] ?? null;
        }
        if (history.length > 0) {
          const candidates = history.filter((t) => t.id !== current?.id);
          return candidates[0] ?? null;
        }
        return current;
      },
    }),
    {
      name: "spotify-queue",
      storage: dedupedStorage(),
      // Capped so a huge context can't blow the localStorage quota, but high
      // enough that real playlists survive a restart whole - repeat-all loops
      // over whatever was restored, so a low cap silently drops the tail.
      // This store only persists on queue changes, not on the position tick.
      partialize: (s) => ({
        queue:         s.queue.slice(0, PERSIST_CAP),
        history:       s.history.slice(-30),
        contextTracks: s.contextTracks.slice(0, PERSIST_CAP),
        contextId:     s.contextId,
        contextUri:    s.contextUri,
        shuffle:       s.shuffle,
        smart:         s.smart,
        repeat:        s.repeat,
      }),
    },
  ),
);

/* Smart Shuffle: Spotify mixes recommendations into a shuffled playlist (or
   Liked Songs). Here one recommendation goes in after every three songs of
   the context, flagged `smart` so the queue can mark them and turning it off
   takes them out again. */

export function smartShuffleAvailable(contextUri: string | null): boolean {
  return !!contextUri && (contextUri.startsWith("spotify:playlist:") || contextUri === LIKED_SONGS_URI);
}

export function interleaveSmart(queue: QueueEntry[], recs: TrackItem[], every = 3): QueueEntry[] {
  const lead = queue.slice(0, queuedCount(queue));
  const rest = queue.slice(lead.length).filter((t) => !t.smart);
  const have = new Set(rest.map((t) => t.id));
  const picks = recs.filter((t) => !have.has(t.id));
  const out: QueueEntry[] = [...lead];
  let r = 0;
  rest.forEach((t, i) => {
    out.push(t);
    if ((i + 1) % every === 0 && r < picks.length) out.push({ ...picks[r++], smart: true });
  });
  return out;
}

let smartFilling = false;
export async function fillSmartShuffle(): Promise<void> {
  if (smartFilling) return;
  const st = useQueueStore.getState();
  if (!st.smart) return;
  smartFilling = true;
  try {
    const { getPlaylistRecommendations, getAutoplayTracks } = await import("../api/internal");
    const ctx = st.contextUri ?? "";
    const known = st.contextTracks.map((t) => t.id);
    const wanted = Math.min(40, Math.max(6, Math.ceil(st.queue.length / 3)));
    const recs = ctx.startsWith("spotify:playlist:")
      ? await getPlaylistRecommendations(ctx.slice("spotify:playlist:".length), known.slice(0, 400), wanted)
      : await getAutoplayTracks(ctx, known.slice(-50));
    const now = useQueueStore.getState();
    // the context changed or Smart Shuffle was turned off meanwhile
    if (!now.smart || now.contextUri !== st.contextUri) return;
    if (recs.length === 0) {
      toast.error("Couldn't load Smart Shuffle recommendations");
      return;
    }
    useQueueStore.setState({ queue: interleaveSmart(now.queue, recs) });
  } catch {
    toast.error("Couldn't load Smart Shuffle recommendations");
  } finally {
    smartFilling = false;
  }
}
