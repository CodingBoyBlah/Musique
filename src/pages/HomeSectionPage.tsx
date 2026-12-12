import { useParams } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { getHomeSection, type HomeItem } from "../api/internal";
import { MediaTile } from "../components/ui/MediaTile";
import { CardGridSkeleton } from "../components/ui/Skeletons";
import { EmptyState } from "../components/ui/EmptyState";
import { TILE_GRID } from "../lib/layout";
import { errMsg } from "../lib/err";

const ROUTE: Partial<Record<HomeItem["kind"], string>> = { playlist: "playlist", album: "album", artist: "artist", show: "show" };

/* "See all" for one home shelf: everything in it, thirty at a time. */
export default function HomeSectionPage() {
  const { id = "" } = useParams();
  const uri = `spotify:section:${id}`;
  const q = useInfiniteQuery({
    queryKey: ["home-section", id],
    queryFn: ({ pageParam }) => getHomeSection(uri, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 30 * 60_000,
    retry: 1,
  });
  const title = q.data?.pages[0]?.section.title || "Home";
  const items = (q.data?.pages.flatMap((p) => p.section.items) ?? []).filter((it) => ROUTE[it.kind]);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "clamp(20px, 2.5vw, 28px)" }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 12 }}>
        <p className="font-bold uppercase" style={{ color: "var(--color-text-dim)", margin: 0, fontSize: 11, letterSpacing: "0.06em" }}>Home</p>
        <h1 className="font-black line-clamp-2" style={{ margin: 0, fontSize: "clamp(28px, 4.4vw, 48px)", lineHeight: 1.04, letterSpacing: "-0.03em", color: "#fff" }}>{title}</h1>
      </header>
      {q.isLoading && <CardGridSkeleton count={15} />}
      {q.error && <EmptyState title="Couldn't load this shelf" description={errMsg(q.error)} />}
      {items.length > 0 && (
        <div style={TILE_GRID}>
          {items.map((it, i) => (
            <div key={`${it.kind}-${it.id}`}>
              <MediaTile to={`/${ROUTE[it.kind]}/${it.id}`} imageUrl={it.image_url} title={it.name} subtitle={it.subtitle} index={i} round={it.kind === "artist"} />
            </div>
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
