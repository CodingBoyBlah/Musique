import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Play } from "@/lib/icons";
import { getRecents, getTracksMetadata, type RecentItem } from "../api/internal";
import { getEpisode } from "../api/podcasts";
import { playTrack } from "../api/playback";
import { usePlayerStore } from "../store/player.store";
import { CoverArt } from "../components/ui/CoverArt";
import { EmptyState } from "../components/ui/EmptyState";
import { TrackRowsSkeleton } from "../components/ui/Skeletons";
import { SegmentedControl } from "../components/playground/PlaygroundControls";
import { SignInPrompt } from "../components/ui/SignInPrompt";
import { useAuthStore } from "../store/auth.store";
import { useIsApple } from "../hooks/useProvider";
import { episodeToTrack } from "../utils/episode";
import { errMsg } from "../lib/err";
import { toast } from "../store/toast.store";

/* Recents, as in Spotify: what you played, newest first, in days. An album
   or playlist you played from shows how many of its songs you heard. */

const FILTERS = ["All", "Music", "Podcasts"] as const;
type Filter = (typeof FILTERS)[number];

const KIND_LABEL: Record<RecentItem["kind"], string> = {
  album: "Album",
  playlist: "Playlist",
  artist: "Artist",
  track: "Song",
  show: "Podcast",
  episode: "Episode",
  collection: "Playlist",
  "your-episodes": "Podcasts",
};

const isPodcast = (k: RecentItem["kind"]) => k === "show" || k === "episode" || k === "your-episodes";

function dayLabel(date: string | null): string {
  if (!date) return "Earlier";
  const d = new Date(`${date}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - d.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function Row({ item }: { item: RecentItem }) {
  const navigate = useNavigate();
  const setCurrentTrack = usePlayerStore((s) => s.setCurrentTrack);
  const playable = item.kind === "track" || item.kind === "episode";

  async function open() {
    try {
      switch (item.kind) {
        case "album":
        case "playlist":
        case "artist":
        case "show":
          navigate(`/${item.kind}/${item.id}`);
          return;
        case "collection":
          navigate("/library?tab=songs");
          return;
        case "your-episodes":
          navigate("/library?tab=podcasts");
          return;
        case "track": {
          const [t] = await getTracksMetadata([item.id]);
          if (!t) throw new Error("That song isn't available");
          setCurrentTrack(t);
          await playTrack(t.id);
          return;
        }
        case "episode": {
          const t = episodeToTrack(await getEpisode(item.id));
          setCurrentTrack(t);
          await playTrack(t.id);
          return;
        }
      }
    } catch (e) {
      toast.error(errMsg(e));
    }
  }

  const sub = [KIND_LABEL[item.kind], item.subtitle && item.subtitle !== KIND_LABEL[item.kind] ? item.subtitle : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <button type="button" className="recent-row focus-ring" onClick={open}>
      <span className={item.kind === "artist" ? "recent-art recent-art--round" : "recent-art"}>
        <CoverArt url={item.image_url} alt="" size={48} />
        {playable && (
          <span className="recent-art-play" aria-hidden>
            <Play size={16} fill="#fff" strokeWidth={0} />
          </span>
        )}
      </span>
      <span className="recent-text">
        <span className="recent-title">{item.title}</span>
        <span className="recent-sub">{sub}</span>
      </span>
      {item.played_count > 0 && (
        <span className="recent-count tnum">
          {item.played_count} {item.played_count === 1 ? "song" : "songs"} played
        </span>
      )}
    </button>
  );
}

export default function RecentsPage() {
  const loggedIn = useAuthStore((s) => s.loggedIn);
  const isApple = useIsApple();
  const [filter, setFilter] = useState<Filter>("All");
  const q = useInfiniteQuery({
    queryKey: ["recents"],
    queryFn: ({ pageParam }) => getRecents(pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 60_000,
    enabled: loggedIn && !isApple,
    retry: 1,
  });

  const groups = useMemo(() => {
    const items = (q.data?.pages.flatMap((p) => p.items) ?? []).filter((it) =>
      filter === "All" ? true : filter === "Podcasts" ? isPodcast(it.kind) : !isPodcast(it.kind),
    );
    const out: { label: string; items: RecentItem[] }[] = [];
    for (const it of items) {
      const label = dayLabel(it.date);
      const last = out[out.length - 1];
      if (last && last.label === label) last.items.push(it);
      else out.push({ label, items: [it] });
    }
    return out;
  }, [q.data, filter]);

  if (!loggedIn) {
    return <SignInPrompt heading="Recents" title="Sign in to see what you played" description="Log in with Spotify to see your listening history." />;
  }
  if (isApple) {
    return <EmptyState title="Recents is a Spotify feature" description="Switch to your Spotify account to see your listening history." />;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "clamp(20px, 2.5vw, 28px)" }}>
      <header style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", flexWrap: "wrap", gap: "12px 24px", paddingTop: 12 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <p className="font-bold uppercase" style={{ color: "var(--color-text-dim)", margin: 0, fontSize: 11, letterSpacing: "0.06em" }}>
            Listening history
          </p>
          <h1 className="font-black" style={{ margin: 0, fontSize: "clamp(28px, 4.4vw, 48px)", lineHeight: 1.04, letterSpacing: "-0.03em", color: "#fff" }}>
            Recents
          </h1>
        </div>
        <SegmentedControl options={[...FILTERS]} value={filter} onChange={(v) => setFilter(v as Filter)} layoutId="recents-filter" />
      </header>

      {q.isLoading && <TrackRowsSkeleton count={10} />}
      {q.error && <EmptyState title="Couldn't load your history" description={errMsg(q.error)} />}
      {q.data && groups.length === 0 && (
        <EmptyState
          title={filter === "All" ? "Nothing played yet" : "Nothing played here yet"}
          description="Songs, albums, playlists and podcasts you play show up here."
        />
      )}

      {groups.map((g, gi) => (
        <section key={`${g.label}-${gi}`} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <h2 className="t-section" style={{ margin: "0 0 6px", fontSize: 15, fontWeight: 700, color: "var(--color-text-hi)" }}>{g.label}</h2>
          {g.items.map((it, i) => (
            <Row key={`${it.kind}-${it.id}-${i}`} item={it} />
          ))}
        </section>
      ))}

      {q.hasNextPage && (
        <div style={{ display: "flex", justifyContent: "center" }}>
          <button type="button" className="btn-pill" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            {q.isFetchingNextPage ? "Loading…" : "Show more"}
          </button>
        </div>
      )}
    </div>
  );
}
