import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dedupedStorage } from "../lib/persistStorage";
import type { RankedResult } from "../lib/searchRank";

/* Recent searches, as in Spotify: the queries you ran and the results you
   opened, newest first, shown when the search field is focused while empty. */

export type RecentSearch =
  | { kind: "query"; query: string }
  // the search result as it was opened, so it reopens without a lookup
  | { kind: "result"; result: RankedResult };

const MAX = 12;

export function recentKey(r: RecentSearch): string {
  return r.kind === "query" ? `q:${r.query.toLowerCase()}` : `${r.result.type}:${r.result.item.id}`;
}

type State = {
  items: RecentSearch[];
  add: (r: RecentSearch) => void;
  remove: (key: string) => void;
  clear: () => void;
};

export const useRecentSearches = create<State>()(
  persist(
    (set) => ({
      items: [],
      add: (r) =>
        set((s) => {
          if (r.kind === "query" && !r.query.trim()) return s;
          const k = recentKey(r);
          return { items: [r, ...s.items.filter((x) => recentKey(x) !== k)].slice(0, MAX) };
        }),
      remove: (key) => set((s) => ({ items: s.items.filter((x) => recentKey(x) !== key) })),
      clear: () => set({ items: [] }),
    }),
    { name: "spotify-recent-searches", storage: dedupedStorage() },
  ),
);
