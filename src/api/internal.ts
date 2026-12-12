import { invoke } from "@tauri-apps/api/core";
import type { TrackItem } from "../types/spotify";

/* wrappers for the internal data layer (spclient / pathfinder, see
src-tauri/src/internal). everything here is best-effort on the rust side: a
moved endpoint degrades one feature, it never takes a page down. */

// bare track ids or uris -> full rows (order kept, unknown ids dropped)
export const getTracksMetadata = (ids: string[]): Promise<TrackItem[]> =>
  invoke("get_tracks_metadata", { ids });

export interface Canvas {
  url: string;
  kind: "video" | "image" | "gif";
  artist_name: string | null;
  artist_avatar: string | null;
}

// the looping visual an artist attached to a track, or null (most tracks)
export const getCanvas = (trackId: string): Promise<Canvas | null> =>
  invoke("get_canvas", { trackId });

export interface CreditPerson {
  name: string;
  artist_id: string | null;
  image_url: string | null;
  roles: string[];
}

export interface TrackCredits {
  track_name: string | null;
  sections: { title: string; people: CreditPerson[] }[];
  sources: string[];
}

export const getTrackCredits = (trackId: string): Promise<TrackCredits> =>
  invoke("get_track_credits", { trackId });

export type RootItem =
  | { kind: "playlist"; id: string; name: string | null; image_url: string | null; length: number | null }
  | { kind: "folder"; id: string; name: string; children: RootItem[] };

// your playlists as spotify arranges them - folders, nesting, order
export const getPlaylistFolders = (): Promise<RootItem[]> => invoke("get_playlist_folders");

export interface RadioResult {
  title: string | null;
  // backing playlist of a track radio, openable as a page
  playlist_id: string | null;
  tracks: TrackItem[];
}

// spotify's radio for a track ("inspired by" mix, apollo station fallback)
export const getTrackRadio = (trackId: string): Promise<RadioResult> =>
  invoke("get_track_radio", { trackId });

// a station from any artist / album / playlist / track uri
export const getStation = (seed: string): Promise<RadioResult> =>
  invoke("get_station", { seed });

// what spotify would autoplay next after this context
export const getAutoplayTracks = (contextUri: string, recentTrackIds: string[]): Promise<TrackItem[]> =>
  invoke("get_autoplay_tracks", { contextUri, recentTrackIds });

export interface ArtistExtras {
  biography: string | null;
  gallery: string[];
  active_years: string | null;
  related: import("../types/spotify").ArtistItem[];
  appears_on: import("../types/spotify").AlbumItem[];
  compilations: import("../types/spotify").AlbumItem[];
}

// bio, related artists, gallery, appears-on (ARTIST_V4)
export const getArtistExtras = (id: string): Promise<ArtistExtras> =>
  invoke("get_artist_extras", { id });

export interface ExtractedColor {
  raw: string | null;
  dark: string | null;
  light: string | null;
}

// spotify's own palette for artwork (pathfinder fetchExtractedColors)
export const getExtractedColors = (imageUrls: string[]): Promise<(ExtractedColor | null)[]> =>
  invoke("get_extracted_colors", { imageUrls });

export interface HomeItem {
  // "collection" = liked songs, "your-episodes" = saved episodes; shortcuts only
  kind: "playlist" | "album" | "artist" | "show" | "episode" | "track" | "collection" | "your-episodes";
  id: string;
  name: string;
  subtitle: string | null;
  image_url: string | null;
  // episodes only: the show it belongs to
  show_id?: string;
}

export interface HomeFeed {
  greeting: string | null;
  sections: { id: string; title: string; items: HomeItem[] }[];
  // spotify's own speed dial: recent / heavy-rotation playlists, albums, artists
  shortcuts?: HomeItem[];
  /** the filter chips over Spotify's home (Music, Podcasts...) */
  chips?: HomeChip[];
}

export interface HomeChip {
  id: string;
  label: string;
  sub_chips: HomeChip[];
}

// spotify's personalised home (daily mixes, daylist, made for you...).
// `facet` is a chip id: the home filtered to it
export const getHomeFeed = (timeZone: string, facet?: string): Promise<HomeFeed> =>
  invoke("get_home_feed", { timeZone, facet: facet ?? null });

// one home shelf's "See all", 30 at a time
export const getHomeSection = (
  uri: string,
  offset = 0,
): Promise<{ section: { id: string; title: string; items: HomeItem[] }; next_offset: number | null }> =>
  invoke("get_home_section", { uri, offset, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" });

export interface ArtistOverview {
  monthly_listeners: number | null;
  followers: number | null;
  world_rank: number | null;
  verified: boolean;
  top_cities: { city: string; country: string | null; listeners: number | null }[];
  header_image: string | null;
  gallery: string[];
  external_links: { name: string; url: string }[];
  discovered_on: HomeItem[];
  featuring: HomeItem[];
  concerts: { title: string; date: string | null; venue: string | null; city: string | null }[];
  merch: { name: string; price: string | null; url: string | null; image_url: string | null }[];
  /** "Artist pick": what the artist pinned to the top of their page */
  pick?: {
    item: HomeItem;
    comment: string | null;
    subtitle: string | null;
    image_url: string | null;
    background_url: string | null;
  } | null;
}

// monthly listeners, top cities, discovered on, tour, merch (pathfinder)
export const getArtistOverview = (id: string): Promise<ArtistOverview> =>
  invoke("get_artist_overview", { id });

// ── browse (Search landing, genre & mood pages) ──────────────────────────
export interface BrowseTile {
  /** spotify:page:<id> */
  uri: string;
  title: string;
  color: string | null;
  image_url: string | null;
}
export interface BrowseSection {
  /** spotify:section:<id> */
  uri: string;
  title: string;
  subtitle: string;
  tiles: BrowseTile[];
  items: HomeItem[];
  total: number;
  next_offset: number | null;
}
export interface BrowsePage {
  uri: string;
  title: string;
  subtitle: string;
  color: string | null;
  image_url: string | null;
  sections: BrowseSection[];
  next_offset: number | null;
}
export const getBrowseAll = (): Promise<BrowsePage> => invoke("get_browse_all");
export const getBrowsePage = (uri: string, offset = 0): Promise<BrowsePage> =>
  invoke("get_browse_page", { uri, offset });
export const getBrowseSection = (uri: string, offset = 0): Promise<BrowseSection> =>
  invoke("get_browse_section", { uri, offset });

// ── playlist folders (rootlist start-group / end-group markers) ──────────
export const createPlaylistFolder = (name: string): Promise<string> =>
  invoke("create_playlist_folder", { name });
export const renamePlaylistFolder = (id: string, name: string): Promise<void> =>
  invoke("rename_playlist_folder", { id, name });
export const deletePlaylistFolder = (id: string): Promise<void> =>
  invoke("delete_playlist_folder", { id });
/** item: `spotify:playlist:<id>` or `folder:<id>`; no folder = top of the library */
export const moveToPlaylistFolder = (item: string, folderId: string | null): Promise<void> =>
  invoke("move_to_playlist_folder", { item, folderId });

// ── Recents (Spotify's listening history) ────────────────────────────────
export interface RecentItem {
  kind: "album" | "playlist" | "artist" | "track" | "show" | "episode" | "collection" | "your-episodes";
  id: string;
  title: string;
  subtitle: string;
  image_url: string | null;
  /** yyyy-mm-dd */
  date: string | null;
  /** songs played from this album / playlist */
  played_count: number;
}
export interface RecentsPage {
  items: RecentItem[];
  next_offset: number | null;
}
export const getRecents = (offset = 0): Promise<RecentsPage> => invoke("get_recents", { offset });

// Spotify's "Recommended songs" for a playlist (playlistextender); `skip`
// holds track ids already shown or already in it
export const getPlaylistRecommendations = (playlistId: string, skip: string[], count = 10): Promise<TrackItem[]> =>
  invoke("get_playlist_recommendations", { playlistId, skip, count });

// ── song page (getTrack) and "You might also like" ───────────────────────
export interface TrackPage {
  id: string;
  name: string;
  playcount: number | null;
  duration_ms: number;
  explicit: boolean;
  artists: { id: string; name: string; image_url: string | null }[];
  album: { id: string; name: string; image_url: string | null; release_date: string | null; album_type: string | null } | null;
  track_number: number | null;
  disc_number: number | null;
}
export const getTrackPage = (id: string): Promise<TrackPage> => invoke("get_track_page", { id });
export const getSimilarAlbums = (trackId: string): Promise<HomeItem[]> => invoke("get_similar_albums", { trackId });
