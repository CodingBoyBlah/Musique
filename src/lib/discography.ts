import type { AlbumItem } from "../types/spotify";

export type DiscographyTab = "albums" | "singles" | "compilations";

/* An artist's releases in the three tabs the page shows. Spotify mixes
   compilations into the albums list (album_type "compilation"); Apple sends
   them separately. Each release lands in one tab only. */
export function splitDiscography(
  albums: readonly AlbumItem[],
  singles: readonly AlbumItem[],
  compilations: readonly AlbumItem[] = [],
): Record<DiscographyTab, AlbumItem[]> {
  const seen = new Set<string>();
  const take = (list: readonly AlbumItem[], keep: (a: AlbumItem) => boolean) =>
    list.filter((a) => keep(a) && !seen.has(a.id) && (seen.add(a.id), true));
  const isComp = (a: AlbumItem) => a.album_type === "compilation";
  const comps = take([...albums, ...compilations], isComp);
  return {
    albums: take(albums, (a) => !isComp(a)),
    singles: take(singles, () => true),
    compilations: [...comps, ...take(compilations, () => true)],
  };
}
