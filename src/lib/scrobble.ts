/* Last.fm scrobble bookkeeping for the track that's playing.

   Last.fm's rule: a track longer than 30s counts once it has been *listened
   to* for half its length or 4 minutes, whichever comes first. Time spent
   paused doesn't count, so this adds up the playing stretches instead of
   measuring from the start. */

import type { TrackItem } from "../types/spotify";

export interface Scrobble {
  /** The primary artist. Last.fm keys scrobbles on one artist; "A, B" would
      file the play under an artist that doesn't exist. */
  artist: string;
  track: string;
  album: string;
  /** Unix seconds when the track started, which is what Last.fm wants. */
  startedAt: number;
  durationMs: number;
  /** Listened time banked before the current playing stretch. */
  heardMs: number;
  /** When the current playing stretch began, or null while paused. */
  resumedAt: number | null;
  scrobbled: boolean;
}

export function startScrobble(track: TrackItem, now = Date.now(), skip = false): Scrobble {
  return {
    artist: track.artists[0]?.name ?? "",
    track: track.name,
    album: track.album?.name ?? "",
    startedAt: Math.floor(now / 1000),
    durationMs: track.duration_ms,
    heardMs: 0,
    resumedAt: now,
    scrobbled: skip,
  };
}

export function notePlaying(s: Scrobble, now = Date.now()): void {
  if (s.resumedAt === null) s.resumedAt = now;
}

export function notePaused(s: Scrobble, now = Date.now()): void {
  if (s.resumedAt !== null) {
    s.heardMs += now - s.resumedAt;
    s.resumedAt = null;
  }
}

export function heardMs(s: Scrobble, now = Date.now()): number {
  return s.heardMs + (s.resumedAt === null ? 0 : now - s.resumedAt);
}

export function shouldScrobble(s: Scrobble, now = Date.now()): boolean {
  if (s.scrobbled || !s.artist || s.durationMs < 30_000) return false;
  return heardMs(s, now) >= Math.min(s.durationMs / 2, 240_000);
}
