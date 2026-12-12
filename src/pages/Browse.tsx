import { memo } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import {
  getBrowseAll, getBrowsePage, getBrowseSection,
  type BrowseSection, type BrowseTile, type HomeItem,
} from "../api/internal";
import { Shelf } from "../components/ui/Shelf";
import { MediaTile } from "../components/ui/MediaTile";
import { SectionTitle, ShowAllButton } from "../components/ui/SectionTitle";
import { CardGridSkeleton } from "../components/ui/Skeletons";
import { EmptyState } from "../components/ui/EmptyState";
import { TILE_GRID } from "../lib/layout";
import { errMsg } from "../lib/err";
import { getGridItemTransition, PRESS, PRESS_TRANSITION } from "../lib/motion";
import { useIsApple } from "../hooks/useProvider";

/* Browse, as on Spotify's Search tab: coloured category tiles (genres, moods,
   charts, podcasts), each opening a page of shelves, each shelf with its own
   "Show all". Shown on the Search page while nothing is typed. */

const MotionLink = motion.create(Link);

const ROUTE: Partial<Record<HomeItem["kind"], string>> = {
  playlist: "playlist",
  album: "album",
  artist: "artist",
  show: "show",
};

export const pageId = (uri: string) => uri.split(":").pop() ?? "";

const PAGE: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "clamp(28px, 3.6vw, 40px)",
  width: "100%",
  boxSizing: "border-box",
};

function Header({ eyebrow, title, color }: { eyebrow: string; title: string; color?: string | null }) {
  return (
    <header style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 12 }}>
      <p className="font-bold uppercase" style={{ color: "var(--color-text-dim)", margin: 0, fontSize: 11, letterSpacing: "0.06em" }}>
        {eyebrow}
      </p>
      <h1
        className="font-black line-clamp-2 break-words"
        style={{
          margin: 0,
          fontSize: "clamp(28px, 4.4vw, 48px)",
          lineHeight: 1.04,
          letterSpacing: "-0.03em",
          color: "#fff",
          textShadow: color ? `0 2px 28px ${color}88` : undefined,
        }}
      >
        {title}
      </h1>
    </header>
  );
}

/* A category tile: Spotify's colour with its artwork tilted into the corner. */
export const CategoryTile = memo(function CategoryTile({ tile, index = 0 }: { tile: BrowseTile; index?: number }) {
  return (
    <MotionLink
      to={`/browse/${pageId(tile.uri)}`}
      className="browse-tile focus-ring"
      whileTap={PRESS}
      transition={{ ...PRESS_TRANSITION, ...getGridItemTransition(index) }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      style={{ background: tile.color ?? "#3a3a3a" }}
    >
      <span className="browse-tile-title">{tile.title}</span>
      {tile.image_url && <img src={tile.image_url} alt="" loading="lazy" decoding="async" className="browse-tile-art" />}
    </MotionLink>
  );
});

function TileGrid({ tiles }: { tiles: BrowseTile[] }) {
  return (
    <div className="browse-grid">
      {tiles.map((t, i) => (
        <CategoryTile key={t.uri} tile={t} index={i} />
      ))}
    </div>
  );
}

function itemTile(it: HomeItem, i: number) {
  return (
    <MediaTile
      to={`/${ROUTE[it.kind]}/${it.id}`}
      imageUrl={it.image_url}
      title={it.name}
      subtitle={it.subtitle}
      index={i}
      round={it.kind === "artist"}
    />
  );
}

function SectionBlock({ section }: { section: BrowseSection }) {
  const navigate = useNavigate();
  const items = section.items.filter((it) => ROUTE[it.kind]);
  if (section.tiles.length > 0) {
    return (
      <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {section.title && <SectionTitle>{section.title}</SectionTitle>}
        <TileGrid tiles={section.tiles} />
      </section>
    );
  }
  if (items.length === 0) return null;
  const more = section.next_offset != null || section.total > items.length;
  return (
    <Shelf
      id={`browse-${pageId(section.uri)}`}
      title={section.title}
      items={items}
      getKey={(it) => `${it.kind}-${it.id}`}
      extra={more && section.uri.startsWith("spotify:section:") ? <ShowAllButton onClick={() => navigate(`/browse/section/${pageId(section.uri)}`)} /> : undefined}
      renderItem={itemTile}
    />
  );
}

/** The landing: "Start browsing" and "Browse all". */
export function BrowseLanding() {
  const isApple = useIsApple();
  const { data, isLoading, error } = useQuery({
    queryKey: ["browse", "all"],
    queryFn: getBrowseAll,
    staleTime: 24 * 60 * 60_000,
    enabled: !isApple,
    retry: 1,
  });
  if (isApple) return null;
  return (
    <div style={PAGE}>
      <Header eyebrow="Search" title="Browse all" />
      {isLoading && <CardGridSkeleton count={12} />}
      {error && <EmptyState title="Couldn't load categories" description={errMsg(error)} />}
      {data?.sections.map((s) => <SectionBlock key={s.uri || s.title} section={s} />)}
    </div>
  );
}

/** One category page (Pop, Chill, Charts...), shelves paged ten at a time. */
export default function BrowsePage() {
  const { id = "" } = useParams();
  const uri = `spotify:page:${id}`;
  const q = useInfiniteQuery({
    queryKey: ["browse", "page", id],
    queryFn: ({ pageParam }) => getBrowsePage(uri, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 60 * 60_000,
    retry: 1,
  });
  if (!id) return <BrowseLanding />;
  const first = q.data?.pages[0];
  const sections = q.data?.pages.flatMap((p) => p.sections) ?? [];
  return (
    <div style={PAGE}>
      <Header eyebrow="Browse" title={first?.title || "Browse"} color={first?.color} />
      {q.isLoading && <CardGridSkeleton count={12} />}
      {q.error && <EmptyState title="Couldn't load this category" description={errMsg(q.error)} />}
      {first && sections.length === 0 && <EmptyState title="Nothing here yet" description="Spotify has nothing in this category right now." />}
      {sections.map((s, i) => <SectionBlock key={`${s.uri}-${i}`} section={s} />)}
      {q.hasNextPage && (
        <div style={{ display: "flex", justifyContent: "center" }}>
          <button type="button" className="btn-pill" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            {q.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}

/** A shelf's "Show all": everything in it, twenty at a time. */
export function BrowseSectionPage() {
  const { id = "" } = useParams();
  const uri = `spotify:section:${id}`;
  const q = useInfiniteQuery({
    queryKey: ["browse", "section", id],
    queryFn: ({ pageParam }) => getBrowseSection(uri, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 60 * 60_000,
    retry: 1,
  });
  const first = q.data?.pages[0];
  const items = (q.data?.pages.flatMap((p) => p.items) ?? []).filter((it) => ROUTE[it.kind]);
  const tiles = q.data?.pages.flatMap((p) => p.tiles) ?? [];
  return (
    <div style={PAGE}>
      <Header eyebrow="Browse" title={first?.title || "Show all"} />
      {q.isLoading && <CardGridSkeleton count={15} />}
      {q.error && <EmptyState title="Couldn't load this shelf" description={errMsg(q.error)} />}
      {tiles.length > 0 && <TileGrid tiles={tiles} />}
      {items.length > 0 && (
        <div style={TILE_GRID}>
          {items.map((it, i) => (
            <div key={`${it.kind}-${it.id}`}>{itemTile(it, i)}</div>
          ))}
        </div>
      )}
      {q.hasNextPage && (
        <div style={{ display: "flex", justifyContent: "center" }}>
          <button type="button" className="btn-pill" disabled={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
            {q.isFetchingNextPage ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}
