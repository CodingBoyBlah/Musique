import { invoke } from "@tauri-apps/api/core";
import type { TrackItem } from "../types/spotify";
import { usePlayerStore } from "../store/player.store";
import { usePrefsStore } from "../store/prefs.store";
import { isApple } from "../hooks/useProvider";
import { appleMusicUrl } from "./share";
import { playheadMs } from "./playClock";

/* Discord Rich Presence follows the player store, which every backend and
   provider (librespot, Soloist, YouTube, Apple, a remote device) already keeps
   accurate. The whole state goes to Rust on every change that matters, so
   flipping the setting on mid-song, or metadata landing after the song started,
   shows up right away. Rust drops repeats, so a resend costs nothing. */

function trackUrl(track: TrackItem): string | null {
  if (!track.id) return null;
  if (isApple()) return appleMusicUrl("track", track.id);
  if (track.id.startsWith("spotify:episode:"))
    return `https://open.spotify.com/episode/${track.id.slice("spotify:episode:".length)}`;
  if (track.id.startsWith("spotify:track:"))
    return `https://open.spotify.com/track/${track.id.slice("spotify:track:".length)}`;
  if (track.id.includes(":")) return null; // local files, YouTube-only ids
  return `https://open.spotify.com/track/${track.id}`;
}

let last = { key: "", startS: 0 };

function push(): void {
  const { currentTrack: track, isPlaying } = usePlayerStore.getState();
  const enabled = usePrefsStore.getState().discordPresence;
  const positionMs = Math.max(0, Math.round(playheadMs()));
  const key = `${enabled}|${isPlaying}|${isApple()}|${track?.id ?? ""}|${track?.name ?? ""}|${track?.album?.image_url ?? ""}`;
  // the song's start time; only a jump (a seek) is worth a resend
  const startS = Math.round((Date.now() - positionMs) / 1000);
  if (key === last.key && Math.abs(startS - last.startS) <= 2) return;
  last = { key, startS };
  invoke("set_discord_presence", {
    enabled,
    playing: isPlaying,
    positionMs,
    track: track
      ? {
          title:      track.name,
          artist:     track.artists.map((a) => a.name).join(", "),
          album:      track.album?.name ?? "",
          coverUrl:   track.album?.image_url ?? null,
          trackUrl:   trackUrl(track),
          durationMs: track.duration_ms || 0,
          provider:   isApple() ? "apple" : "spotify",
        }
      : null,
  }).catch(() => {});
}

let started = false;

/** Starts mirroring the player to Discord. Safe to call more than once. */
export function startDiscordPresence(): void {
  if (started) return;
  started = true;
  usePlayerStore.subscribe((s, p) => {
    if (
      s.currentTrack !== p.currentTrack ||
      s.isPlaying !== p.isPlaying ||
      (s.positionMs !== p.positionMs && s.positionMs !== s.tickPos)
    )
      push();
  });
  usePrefsStore.subscribe((s, p) => {
    if (s.discordPresence !== p.discordPresence) push();
  });
  push();
}
