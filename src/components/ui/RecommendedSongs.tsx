import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RefreshCw, Check } from "@/lib/icons";
import { getPlaylistRecommendations } from "../../api/internal";
import { addTrackToPlaylist } from "../../api/library";
import { playTrack } from "../../api/playback";
import { usePlayerStore } from "../../store/player.store";
import { CoverArt } from "./CoverArt";
import { SectionTitle } from "./SectionTitle";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import { fmtMs } from "../../utils/fmt";
import type { TrackItem } from "../../types/spotify";

/* "Recommended songs" under a playlist you can edit, as in Spotify: songs
   based on what's already in it, one click to add, Refresh for another
   batch. */
export function RecommendedSongs({ playlistId, trackIds }: { playlistId: string; trackIds: string[] }) {
  const qc = useQueryClient();
  // ids shown so far, so Refresh brings new ones
  const [seen, setSeen] = useState<string[]>([]);
  const [round, setRound] = useState(0);
  const [added, setAdded] = useState<Set<string>>(new Set());
  const setCurrentTrack = usePlayerStore((s) => s.setCurrentTrack);
  const skip = useMemo(() => [...trackIds, ...seen], [trackIds, seen]);

  const { data = [], isFetching, error } = useQuery({
    queryKey: ["playlist-recommendations", playlistId, round],
    queryFn: () => getPlaylistRecommendations(playlistId, skip, 10),
    staleTime: Infinity,
    retry: false,
  });
  const shown = data.filter((t) => !trackIds.includes(t.id) || added.has(t.id));

  async function add(t: TrackItem) {
    setAdded((s) => new Set(s).add(t.id));
    try {
      await addTrackToPlaylist(playlistId, t.id);
      void qc.invalidateQueries({ queryKey: ["playlist", playlistId] });
      toast(`Added to playlist`);
    } catch (e) {
      setAdded((s) => {
        const n = new Set(s);
        n.delete(t.id);
        return n;
      });
      toast.error(`Couldn't add: ${errMsg(e)}`);
    }
  }

  function refresh() {
    setSeen((s) => [...s, ...data.map((t) => t.id)]);
    setRound((r) => r + 1);
  }

  if (error || (!isFetching && shown.length === 0 && round === 0)) return null;

  return (
    <section aria-labelledby="pl-recommended" style={{ marginTop: 32 }}>
      <SectionTitle
        id="pl-recommended"
        right={
          <button type="button" className="btn-text t-caption" onClick={refresh} disabled={isFetching} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "4px 8px", borderRadius: 6 }}>
            <RefreshCw size={13} strokeWidth={2.2} /> Refresh
          </button>
        }
      >
        Recommended songs
      </SectionTitle>
      <p className="t-caption" style={{ margin: "-4px 0 10px", color: "var(--color-text-dim)" }}>Based on what's in this playlist</p>
      <div style={{ display: "flex", flexDirection: "column", opacity: isFetching ? 0.55 : 1, transition: "opacity 0.15s ease" }}>
        {shown.map((t) => {
          const done = added.has(t.id);
          return (
            <div key={t.id} className="recent-row" style={{ cursor: "default" }} onDoubleClick={() => { setCurrentTrack(t); playTrack(t.id).catch(() => {}); }}>
              <span className="recent-art" style={{ width: 40, height: 40 }}>
                <CoverArt url={t.album?.image_url ?? null} alt="" size={40} />
              </span>
              <span className="recent-text">
                <span className="recent-title">{t.name}</span>
                <span className="recent-sub">{t.artists.map((a) => a.name).join(", ")}{t.album ? ` · ${t.album.name}` : ""}</span>
              </span>
              <span className="recent-count tnum">{fmtMs(t.duration_ms)}</span>
              <button
                type="button"
                className="btn-pill"
                disabled={done}
                onClick={() => add(t)}
                aria-label={done ? `${t.name} added` : `Add ${t.name} to this playlist`}
                style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}
              >
                {done ? <Check size={13} strokeWidth={2.4} /> : <Plus size={13} strokeWidth={2.4} />}
                {done ? "Added" : "Add"}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
