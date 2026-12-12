import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Search, Plus, Check, X } from "@/lib/icons";
import { useSearch } from "../../hooks/useSearch";
import { addTrackToPlaylist } from "../../api/library";
import { CoverArt } from "./CoverArt";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import { fmtMs } from "../../utils/fmt";
import type { TrackItem } from "../../types/spotify";

/* "Let's find something for your playlist", as at the foot of a playlist
   you own in Spotify: search the catalogue right there and add songs one
   click at a time. Open by default on an empty playlist. */
export function AddSongsSearch({ playlistId, trackIds, empty }: { playlistId: string; trackIds: string[]; empty: boolean }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(empty);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [added, setAdded] = useState<Set<string>>(new Set());
  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), 200);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => {
    if (empty) setOpen(true);
  }, [empty]);
  const { data, isFetching } = useSearch(open ? query : "");
  const results = (data?.tracks ?? []).slice(0, 10);

  async function add(t: TrackItem) {
    setAdded((s) => new Set(s).add(t.id));
    try {
      await addTrackToPlaylist(playlistId, t.id);
      void qc.invalidateQueries({ queryKey: ["playlist", playlistId] });
      void qc.invalidateQueries({ queryKey: ["library", "playlists"] });
    } catch (e) {
      setAdded((s) => {
        const n = new Set(s);
        n.delete(t.id);
        return n;
      });
      toast.error(`Couldn't add: ${errMsg(e)}`);
    }
  }

  if (!open) {
    return (
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
        <button type="button" className="btn-text t-caption" onClick={() => setOpen(true)} style={{ fontSize: 13, fontWeight: 600, padding: "6px 10px", borderRadius: 8 }}>
          Find more songs
        </button>
      </div>
    );
  }

  return (
    <section aria-labelledby="pl-add-songs" style={{ marginTop: empty ? 8 : 28, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <h2 id="pl-add-songs" className="t-title" style={{ margin: 0, fontSize: 18, fontWeight: 700, color: "var(--color-text-hi)" }}>
          Let's find something for your playlist
        </h2>
        {!empty && (
          <button type="button" className="btn-icon" aria-label="Close" onClick={() => setOpen(false)} style={{ width: 30, height: 30, borderRadius: "50%" }}>
            <X size={14} strokeWidth={2.2} />
          </button>
        )}
      </div>
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          maxWidth: 420,
          padding: "0 12px",
          height: 38,
          borderRadius: 10,
          background: "rgba(255,255,255,0.07)",
          border: "1px solid rgba(255,255,255,0.1)",
        }}
      >
        <Search size={15} strokeWidth={2.1} style={{ color: "var(--color-text-dim)", flexShrink: 0 }} />
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Search for songs"
          aria-label="Search for songs to add"
          autoFocus={!empty}
          spellCheck={false}
          style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", color: "var(--color-text-hi)", fontSize: 14, fontFamily: "inherit" }}
        />
      </label>
      {query && !isFetching && results.length === 0 && (
        <p className="t-caption" style={{ color: "var(--color-text-dim)", margin: 0 }}>No songs found for “{query}”.</p>
      )}
      <div style={{ display: "flex", flexDirection: "column", opacity: isFetching ? 0.6 : 1, transition: "opacity 0.15s ease" }}>
        {results.map((t) => {
          const done = added.has(t.id) || trackIds.includes(t.id);
          return (
            <div key={t.id} className="recent-row" style={{ cursor: "default" }}>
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
                aria-label={done ? `${t.name} is in this playlist` : `Add ${t.name}`}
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
