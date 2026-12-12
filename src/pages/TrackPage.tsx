import { useMemo } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { Heart, ListPlus, Radio } from "@/lib/icons";
import { getTrackPage, getTracksMetadata } from "../api/internal";
import { playTrack } from "../api/playback";
import { PageHeader } from "../components/ui/PageHeader";
import { Loader } from "../components/ui/Loader";
import { EmptyState } from "../components/ui/EmptyState";
import { SectionTitle } from "../components/ui/SectionTitle";
import { CoverArt } from "../components/ui/CoverArt";
import { CreditsList } from "../components/ui/CreditsList";
import { TrackRow, useTrackRowActions } from "../components/ui/TrackRow";
import { Tooltip } from "../components/ui/Tooltip";
import { AnimatedPlayPause } from "../components/playground/AnimatedIcons";
import { useAlbum } from "../hooks/useAlbum";
import { useSavedTrackIds, useToggleLike } from "../hooks/useLibrary";
import { usePlayerStore } from "../store/player.store";
import { useQueueStore } from "../store/queue.store";
import { useAddToPlaylistStore } from "../store/addToPlaylist.store";
import { transportPause, transportPlay } from "../hooks/usePlayerControls";
import { playTrackRadio } from "../utils/radio";
import { fmtMs } from "../utils/fmt";
import { errMsg } from "../lib/err";
import { PRESS, PRESS_TRANSITION } from "../lib/motion";

/* A song's own page, as in Spotify: the cover, who made it, how often it's
   been played, then its artists, its credits and the rest of its album. */

function fmtCount(n: number): string {
  return n.toLocaleString();
}

export default function TrackPage() {
  const { id = "" } = useParams();
  const { data: page, isLoading, error } = useQuery({
    queryKey: ["track-page", id],
    queryFn: () => getTrackPage(id),
    enabled: !!id,
    staleTime: 60 * 60_000,
  });
  // the playable row (TrackItem) for queueing, liking and the player
  const { data: item } = useQuery({
    queryKey: ["track-item", id],
    queryFn: async () => (await getTracksMetadata([id]))[0] ?? null,
    enabled: !!id,
    staleTime: 60 * 60_000,
  });
  const { data: album } = useAlbum(page?.album?.id);
  const albumTracks = album?.tracks ?? [];
  const ids = useMemo(() => [id, ...albumTracks.map((t) => t.id)], [id, albumTracks]);
  const { data: saved = [] } = useSavedTrackIds(ids);
  const likedSet = useMemo(() => new Set(saved), [saved]);
  const toggleLike = useToggleLike();
  const actions = useTrackRowActions(likedSet, toggleLike);
  const enqueue = useQueueStore((s) => s.enqueue);
  const currentId = usePlayerStore((s) => s.currentId);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const openAddToPlaylist = useAddToPlaylistStore((s) => s.open);

  // play the album from a row; the header's Play starts at this song
  function playAlbumAt(index: number) {
    const start = useQueueStore.getState().playContext(albumTracks, index, album?.id ?? null, album ? `spotify:album:${album.id}` : null);
    if (start) {
      usePlayerStore.getState().setCurrentTrack(start);
      playTrack(start.id).catch(() => {});
    }
  }
  actions.setHandlers(playAlbumAt);

  if (isLoading) return <Loader label="Loading song" />;
  if (error || !page) return <EmptyState title="Couldn't load this song" description={error ? errMsg(error) : undefined} />;

  const thisPlaying = currentId === page.id && isPlaying;
  const liked = likedSet.has(page.id);
  function playThis() {
    if (currentId === page!.id) {
      if (isPlaying) transportPause();
      else transportPlay();
      return;
    }
    const at = albumTracks.findIndex((t) => t.id === page!.id);
    if (at >= 0) return playAlbumAt(at);
    if (item) {
      usePlayerStore.getState().setCurrentTrack(item);
      playTrack(item.id).catch(() => {});
    }
  }

  const year = page.album?.release_date?.slice(0, 4);
  return (
    <div className="flex flex-col" style={{ gap: "clamp(24px, 3vw, 36px)" }}>
      <PageHeader imageUrl={page.album?.image_url ?? null} eyebrow="Song" title={page.name}>
        <p className="text-sm" style={{ color: "var(--color-text-dim)", margin: 0 }}>
          {page.artists.map((a, i) => (
            <span key={a.id}>
              {i > 0 && ", "}
              <Link to={`/artist/${a.id}`} style={{ color: "var(--color-text-hi)", fontWeight: 600, textDecoration: "none" }}>{a.name}</Link>
            </span>
          ))}
          {page.album && (
            <>
              {" · "}
              <Link to={`/album/${page.album.id}`} style={{ color: "inherit", textDecoration: "none" }}>{page.album.name}</Link>
            </>
          )}
          {year && <> · {year}</>}
          <span className="tnum"> · {fmtMs(page.duration_ms)}</span>
          {page.playcount != null && <span className="tnum"> · {fmtCount(page.playcount)} plays</span>}
        </p>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
          <motion.button
            type="button"
            className="btn-primary focus-ring"
            onClick={playThis}
            whileTap={PRESS}
            transition={PRESS_TRANSITION}
            aria-label={thisPlaying ? "Pause" : "Play"}
            style={{ height: 40, padding: "0 20px", borderRadius: 99, display: "inline-flex", alignItems: "center", gap: 8 }}
          >
            <AnimatedPlayPause isPlaying={thisPlaying} size={15} strokeWidth={2.4} fill="currentColor" />
            {thisPlaying ? "Pause" : "Play"}
          </motion.button>
          <Tooltip label={liked ? "Remove from Liked Songs" : "Save to Liked Songs"} side="top">
            <button
              type="button"
              className="ghost-pill focus-ring"
              aria-pressed={liked}
              data-on={liked}
              onClick={() => toggleLike.mutate({ id: page.id, liked })}
              style={{ width: 40, height: 40, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", color: liked ? "var(--color-accent)" : "#fff" }}
            >
              <Heart size={18} strokeWidth={2.1} active={liked} />
            </button>
          </Tooltip>
          {item && (
            <>
              <Tooltip label="Add to playlist" side="top">
                <button type="button" className="ghost-pill focus-ring" aria-label="Add to playlist" onClick={() => openAddToPlaylist(item)} style={{ width: 40, height: 40, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff" }}>
                  <ListPlus size={18} strokeWidth={2.1} />
                </button>
              </Tooltip>
              <Tooltip label="Start radio" side="top">
                <button type="button" className="ghost-pill focus-ring" aria-label="Start radio" onClick={() => { playTrackRadio(item); }} style={{ width: 40, height: 40, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", color: "#fff" }}>
                  <Radio size={18} strokeWidth={2.1} />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      </PageHeader>

      {page.artists.length > 0 && (
        <section aria-labelledby="track-artists">
          <SectionTitle id="track-artists">{page.artists.length === 1 ? "Artist" : "Artists"}</SectionTitle>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {page.artists.map((a) => (
              <Link key={a.id} to={`/artist/${a.id}`} className="recent-row" style={{ textDecoration: "none" }}>
                <span className="recent-art recent-art--round">
                  <CoverArt url={a.image_url} alt="" size={48} />
                </span>
                <span className="recent-text">
                  <span className="recent-title">{a.name}</span>
                  <span className="recent-sub">Artist</span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section aria-labelledby="track-credits">
        <SectionTitle id="track-credits">Credits</SectionTitle>
        <CreditsList trackId={page.id} />
      </section>

      {album && albumTracks.length > 1 && (
        <section aria-labelledby="track-album">
          <SectionTitle id="track-album">From {album.name}</SectionTitle>
          <div style={{ margin: "0 -12px" }}>
            {albumTracks.map((t, i) => (
              <TrackRow
                key={t.id}
                track={t}
                index={i}
                showCover={false}
                striped={false}
                liked={likedSet.has(t.id)}
                onPlay={actions.onPlay}
                onQueue={enqueue}
                onToggleLike={actions.onToggleLike}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
