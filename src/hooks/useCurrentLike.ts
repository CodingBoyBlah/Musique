import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getSavedTrackIds, saveTrack, unsaveTrack } from "../api/library";
import { usePlayerStore } from "../store/player.store";
import { isEpisodeId } from "../utils/episode";
import { toast } from "../store/toast.store";
import { errMsg } from "../lib/err";

/* Is the song that's playing in Liked Songs, and a toggle for it. The heart
   answers the click at once; a failed write puts it back and says so. */
export function useCurrentLike() {
  const qc = useQueryClient();
  const track = usePlayerStore((s) => s.currentTrack);
  const id = track && !isEpisodeId(track.id) ? track.id : null;
  const key = ["library", "current-liked", id];
  const { data: liked = false } = useQuery({
    queryKey: key,
    queryFn: async () => (await getSavedTrackIds([id!])).includes(id!),
    enabled: !!id,
    staleTime: 60_000,
  });

  const toggle = useCallback(async () => {
    if (!id) return;
    const next = !liked;
    qc.setQueryData(key, next);
    try {
      await (next ? saveTrack(id) : unsaveTrack(id));
      toast(next ? "Added to Liked Songs" : "Removed from Liked Songs");
      void qc.invalidateQueries({ queryKey: ["library", "saved-ids"] });
      void qc.invalidateQueries({ queryKey: ["library", "liked"] });
      void qc.invalidateQueries({ queryKey: ["library", "liked-by-artist"] });
    } catch (e) {
      qc.setQueryData(key, !next);
      toast.error(`Couldn't update Liked Songs: ${errMsg(e)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, liked, qc]);

  return { id, liked, toggle };
}

/* Spotify's shortcut for liking the current song: Alt+Shift+B (⌥⇧B). */
export function useLikeShortcut(toggle: () => void, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === "KeyB") {
        const el = e.target as HTMLElement | null;
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, enabled]);
}
