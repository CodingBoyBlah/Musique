import { invoke } from "@tauri-apps/api/core";
import type { AlbumItem, ArtistItem, TrackItem } from "../types/spotify";

export type StatsRange = "week" | "month" | "year" | "all";

export interface Ranked<T> {
  item: T;
  plays: number;
}

export interface ListeningStats {
  range: StatsRange;
  total_ms: number;
  plays: number;
  distinct_tracks: number;
  distinct_artists: number;
  current_streak: number;
  longest_streak: number;
  // [weekday 0=sun][hour], local time
  heatmap: number[][];
  top_tracks: Ranked<TrackItem>[];
  top_artists: Ranked<ArtistItem>[];
  top_albums: Ranked<AlbumItem>[];
  top_genres: { genre: string; share: number }[];
  on_repeat: Ranked<TrackItem>[];
  forgotten: Ranked<TrackItem>[];
  discoveries: Ranked<TrackItem>[];
  biggest_day: [string, number] | null;
}

// local fallback: computed from what you have played in musique - no network
export const getListeningStats = (range: StatsRange): Promise<ListeningStats> =>
  invoke("get_listening_stats", { range });


export type SpotifyRange = "short_term" | "medium_term" | "long_term";

export interface SpotifyStats {
  time_range: SpotifyRange;
  // spotify's own rank order, across every device on the account
  top_tracks: TrackItem[];
  top_artists: ArtistItem[];
  top_albums: AlbumItem[];
  top_genres: { genre: string; share: number }[];
}

// spotify's own top lists (me/top), cached by the library sync
export const getSpotifyStats = (timeRange: SpotifyRange): Promise<SpotifyStats> =>
  invoke("get_spotify_stats", { timeRange });
