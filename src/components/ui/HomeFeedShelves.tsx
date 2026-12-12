import { useQuery } from "@tanstack/react-query";
import { getHomeFeed, type HomeItem } from "../../api/internal";
import { Shelf } from "./Shelf";
import { ShowAllButton } from "./SectionTitle";
import { useNavigate } from "react-router-dom";
import { MediaTile } from "./MediaTile";
import { collectMixes, isMix } from "../../lib/mixes";

const ROUTE: Partial<Record<HomeItem["kind"], string>> = {
  playlist: "playlist",
  album: "album",
  artist: "artist",
  show: "show",
};

// shared by the shelves and the speed dial, which reads its shortcuts
export function useHomeFeed() {
  return useQuery({
    queryKey: ["library", "home-feed"],
    queryFn: () => getHomeFeed(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    staleTime: 30 * 60_000,
    retry: false,
  });
}

/* spotify's own home shelves - daily mixes, daylist, discover weekly, release
radar and the rest of made-for-you. best effort: if the feed can't be read,
this renders nothing and the local shelves below carry the page. */
export function HomeFeedShelves({ facet }: { facet?: string } = {}) {
  const all = useHomeFeed();
  const filtered = useQuery({
    queryKey: ["library", "home-feed", facet ?? ""],
    queryFn: () => getHomeFeed(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", facet),
    staleTime: 30 * 60_000,
    enabled: !!facet,
    retry: false,
  });
  const navigate = useNavigate();
  const data = facet ? filtered.data : all.data;
  if (!data) return null;
  // the mixes have their own row (YourMixes), so they aren't shown twice
  const mixesShown = !facet && collectMixes(data).length >= 2;
  return (
    <>
      {data.sections.map((section) => {
        // only things that have a page to open
        const items = section.items.filter((it) => ROUTE[it.kind] && !(mixesShown && isMix(it)));
        if (items.length < 2) return null;
        return (
          <Shelf
            key={section.id}
            id={`home-feed-${section.id.replace(/[^a-zA-Z0-9]/g, "")}`}
            title={section.title}
            items={items}
            getKey={(it) => `${it.kind}-${it.id}`}
            extra={
              section.id.startsWith("spotify:section:") ? (
                <ShowAllButton label="See all" onClick={() => navigate(`/home/section/${section.id.slice("spotify:section:".length)}`)} />
              ) : undefined
            }
            renderItem={(it, i) => (
              <MediaTile
                to={`/${ROUTE[it.kind]}/${it.id}`}
                imageUrl={it.image_url}
                title={it.name}
                subtitle={it.subtitle}
                index={i}
                round={it.kind === "artist"}
              />
            )}
          />
        );
      })}
    </>
  );
}

/* The account's own mixes in one row: Daily Mix 1-6, the artist, genre and
   decade mixes, Discover Weekly and Release Radar (Apple Music: the personal
   mixes). They play like any playlist. */
export function YourMixes() {
  const { data } = useHomeFeed();
  const mixes = collectMixes(data);
  if (mixes.length < 2) return null;
  return (
    <Shelf
      id="home-your-mixes"
      title="Your mixes"
      items={mixes}
      getKey={(it) => it.id}
      renderItem={(it, i) => (
        <MediaTile to={`/playlist/${it.id}`} imageUrl={it.image_url} title={it.name} subtitle={it.subtitle} index={i} />
      )}
    />
  );
}

/* The filter chips over Spotify's home, as in the app: All, then Spotify's
   own (Music, Podcasts, ...). A chip with sub-chips shows them once chosen. */
export function HomeChips({ facet, onChange }: { facet: string; onChange: (facet: string) => void }) {
  const { data } = useHomeFeed();
  const chips = data?.chips ?? [];
  if (chips.length === 0) return null;
  const parent = chips.find((c) => c.id === facet || c.sub_chips.some((s) => s.id === facet));
  const row = [
    { id: "", label: "All" },
    ...(parent ? [parent, ...parent.sub_chips] : chips),
  ];
  return (
    <div role="toolbar" aria-label="Filter your home" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      {row.map((c) => {
        const on = c.id === facet || (c.id === "" && !facet);
        return (
          <button
            key={c.id || "all"}
            type="button"
            className="home-chip focus-ring"
            aria-pressed={on}
            data-on={on || undefined}
            onClick={() => onChange(on && c.id ? (parent && c.id !== parent.id ? parent.id : "") : c.id)}
          >
            {c.label}
          </button>
        );
      })}
    </div>
  );
}
