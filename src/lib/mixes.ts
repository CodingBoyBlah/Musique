import type { HomeFeed, HomeItem } from "../api/internal";

/* The account's own mixes, out of the personalised home feed.

   Spotify's made-for-you mixes (Daily Mix 1-6, artist, genre and decade
   mixes, On Repeat) are playlists whose ids start `37i9dQZF1E`; Discover
   Weekly and Release Radar are `37i9dQZEVX`. Apple Music's personal mixes
   (Favorites Mix, Chill Mix, New Music Mix...) are `pl.pm-` playlists. Editorial
   playlists ("This Is ...", genre lists) use other prefixes and stay out. */
const MIX_PREFIXES = ["37i9dQZF1E", "37i9dQZEVX", "pl.pm-"];

export function isMix(item: HomeItem): boolean {
  return item.kind === "playlist" && MIX_PREFIXES.some((p) => item.id.startsWith(p));
}

/** Every mix in the feed once: Daily Mixes in number order first, then the
 * rest in the order the feed shows them. */
export function collectMixes(feed: HomeFeed | undefined | null): HomeItem[] {
  if (!feed) return [];
  const seen = new Set<string>();
  const all: HomeItem[] = [];
  for (const item of [...(feed.shortcuts ?? []), ...feed.sections.flatMap((s) => s.items)]) {
    if (isMix(item) && !seen.has(item.id)) {
      seen.add(item.id);
      all.push(item);
    }
  }
  const daily = (i: HomeItem) => {
    const m = /^Daily Mix (\d+)$/i.exec(i.name.trim());
    return m ? Number(m[1]) : Infinity;
  };
  return all
    .map((item, at) => ({ item, at }))
    .sort((a, b) => daily(a.item) - daily(b.item) || a.at - b.at)
    .map((x) => x.item);
}
