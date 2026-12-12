import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dedupedStorage } from "../lib/persistStorage";
import type { TrackItem } from "../types/spotify";

/* Saved queues: a snapshot of what's playing and what's next, kept under a
   name to come back to. Local to this computer, like Musique for Android. */

export interface SavedQueue {
  id: string;
  name: string;
  tracks: TrackItem[];
  createdAt: number;
}

// a saved queue keeps at most this many songs (storage stays small)
const CAP = 500;
const MAX_QUEUES = 30;

type State = {
  queues: SavedQueue[];
  save: (name: string, tracks: TrackItem[]) => SavedQueue | null;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
};

// what to store of a track: the row as shown, without queue flags
function plain(t: TrackItem): TrackItem {
  const { queued: _q, smart: _s, ...rest } = t as TrackItem & { queued?: true; smart?: true };
  return rest;
}

export const useSavedQueues = create<State>()(
  persist(
    (set) => ({
      queues: [],
      save: (name, tracks) => {
        const n = name.trim();
        if (!n || tracks.length === 0) return null;
        const q: SavedQueue = {
          id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name: n.slice(0, 80),
          tracks: tracks.slice(0, CAP).map(plain),
          createdAt: Date.now(),
        };
        set((s) => ({ queues: [q, ...s.queues].slice(0, MAX_QUEUES) }));
        return q;
      },
      rename: (id, name) =>
        set((s) => ({ queues: s.queues.map((q) => (q.id === id && name.trim() ? { ...q, name: name.trim().slice(0, 80) } : q)) })),
      remove: (id) => set((s) => ({ queues: s.queues.filter((q) => q.id !== id) })),
    }),
    { name: "spotify-saved-queues", storage: dedupedStorage() },
  ),
);
