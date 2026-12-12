import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getLikedSongsByArtist } from "../../api/library";
import { TrackRow, useTrackRowActions } from "./TrackRow";
import { SectionTitle, ShowAllButton } from "./SectionTitle";
import { useQueueStore } from "../../store/queue.store";
import { usePlayerStore } from "../../store/player.store";
import { useToggleLike } from "../../hooks/useLibrary";
import { playTrack } from "../../api/playback";

const COLLAPSED = 5;

/* "Liked songs" on an artist page, as in Spotify: the songs by this artist
   you've saved, playable as their own list. Hidden when there are none. */
export function ArtistLikedSongs({ artistId, artistName }: { artistId: string; artistName: string }) {
  const { data: tracks = [] } = useQuery({
    queryKey: ["library", "liked-by-artist", artistId],
    queryFn: () => getLikedSongsByArtist(artistId),
    staleTime: 60_000,
  });
  const [all, setAll] = useState(false);
  const enqueue = useQueueStore((s) => s.enqueue);
  const toggleLike = useToggleLike();
  const likedSet = useMemo(() => new Set(tracks.map((t) => t.id)), [tracks]);
  const actions = useTrackRowActions(likedSet, toggleLike);
  actions.setHandlers((index) => {
    const start = useQueueStore.getState().playContext(tracks, index, `liked-by-${artistId}`, null);
    if (start) {
      usePlayerStore.getState().setCurrentTrack(start);
      playTrack(start.id).catch(() => {});
    }
  });

  if (tracks.length === 0) return null;
  const shown = all ? tracks : tracks.slice(0, COLLAPSED);
  return (
    <section aria-labelledby="artist-liked">
      <SectionTitle
        id="artist-liked"
        right={tracks.length > COLLAPSED && <ShowAllButton onClick={() => setAll((v) => !v)} label={all ? "Show less" : "Show all"} />}
      >
        Liked songs
      </SectionTitle>
      <p className="t-caption" style={{ margin: "-4px 0 8px", color: "var(--color-text-dim)" }}>
        You've liked {tracks.length} {tracks.length === 1 ? "song" : "songs"} by {artistName}
      </p>
      <div style={{ margin: "0 -12px" }}>
        {shown.map((t, i) => (
          <TrackRow
            key={t.id}
            track={t}
            index={i}
            showAlbum
            striped={false}
            liked
            onPlay={actions.onPlay}
            onQueue={enqueue}
            onToggleLike={actions.onToggleLike}
          />
        ))}
      </div>
    </section>
  );
}
