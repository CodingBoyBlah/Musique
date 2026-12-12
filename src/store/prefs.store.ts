import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dedupedStorage } from "../lib/persistStorage";
import {
  type AudioQuality,
  getAudioQuality,
  setAudioQuality as setApiAudioQuality,
  getAudioCacheLimit,
  setAudioCacheLimit as setApiAudioCacheLimit,
} from "../api/playback";
import { requestNotificationPermission } from "../api/media";

// what the sidebar's last section lists: only what you pinned, or every
// playlist in your library
export type SidebarMode = "pins" | "playlists";
// the player bar: a floating capsule, or a full-width bar along the card's foot
export type PlayerStyle = "island" | "dock";
// the immersive view's artwork: full bleed down the left, or a framed cover
export type ImmersiveArt = "edge" | "classic";
// the interface font: Musique's own, or the operating system's
export type UiFont = "musique" | "system";

interface PrefsStore {
  // audio streaming bitrate (96: Normal, 160: High, 320: Very high)
  audioQuality: AudioQuality;
  setAudioQuality: (v: AudioQuality) => void;

  // audio cache limit on disk in megabytes
  audioCacheLimitMb: number;
  setAudioCacheLimitMb: (v: number) => void;

  // os notification each time a new track starts
  notifyOnTrack: boolean;
  setNotifyOnTrack: (v: boolean) => void;

  // ask before closing the window while music is still playing
  promptOnClose: boolean;
  setPromptOnClose: (v: boolean) => void;

  // push the now-playing track to discord as rich presence
  discordPresence: boolean;
  setDiscordPresence: (v: boolean) => void;

  // let the immersive view's blurred-cover background drift. off = still.
  ambientMotion: boolean;
  setAmbientMotion: (v: boolean) => void;

  // play the artist's canvas (looping video) in place of the cover
  showCanvas: boolean;
  setShowCanvas: (v: boolean) => void;

  playerStyle: PlayerStyle;
  setPlayerStyle: (v: PlayerStyle) => void;
  immersiveArt: ImmersiveArt;
  setImmersiveArt: (v: ImmersiveArt) => void;
  uiFont: UiFont;
  setUiFont: (v: UiFont) => void;

  // reveal synced backing vocals with their main lyric, including overlaps
  autoHideSublyrics: boolean;
  setAutoHideSublyrics: (v: boolean) => void;

  // whole-app zoom factor (1 = 100%). applied to the webview by lib/zoom.ts
  uiZoom: number;
  setUiZoom: (v: number) => void;

  // optional pages / panels the user can switch off entirely
  showStats: boolean;
  setShowStats: (v: boolean) => void;
  showFriends: boolean;
  setShowFriends: (v: boolean) => void;

  // podcast playback speed, remembered across episodes (music is always 1x)
  podcastSpeed: number;
  setPodcastSpeed: (v: number) => void;

  sidebarMode: SidebarMode;
  setSidebarMode: (v: SidebarMode) => void;
}

export const usePrefsStore = create<PrefsStore>()(
  persist(
    (set, get) => ({
      audioQuality: "320",
      setAudioQuality: (v) => {
        const prev = get().audioQuality;
        set({ audioQuality: v });
        setApiAudioQuality(v).catch((err) => {
          console.error("[prefs] set_audio_quality failed:", err);
          set({ audioQuality: prev });
        });
      },

      audioCacheLimitMb: 2048,
      setAudioCacheLimitMb: (v) => {
        const prev = get().audioCacheLimitMb;
        set({ audioCacheLimitMb: v });
        setApiAudioCacheLimit(v).catch((err) => {
          console.error("[prefs] set_audio_cache_limit failed:", err);
          set({ audioCacheLimitMb: prev });
        });
      },

      notifyOnTrack: true,
      setNotifyOnTrack: (v) => {
        set({ notifyOnTrack: v });
        if (v) {
          requestNotificationPermission().catch(() => {});
        }
      },

      promptOnClose: true,
      setPromptOnClose: (v) => set({ promptOnClose: v }),

      discordPresence: true,
      setDiscordPresence: (v) => set({ discordPresence: v }),

      ambientMotion: true,
      setAmbientMotion: (v) => set({ ambientMotion: v }),

      showCanvas: true,
      setShowCanvas: (v) => set({ showCanvas: v }),
      playerStyle: "island",
      setPlayerStyle: (v) => set({ playerStyle: v }),
      immersiveArt: "edge",
      setImmersiveArt: (v) => set({ immersiveArt: v }),
      uiFont: "musique",
      setUiFont: (v) => set({ uiFont: v }),

      autoHideSublyrics: true,
      setAutoHideSublyrics: (v) => set({ autoHideSublyrics: v }),

      uiZoom: 1,
      setUiZoom: (v) => set({ uiZoom: v }),

      showStats: true,
      setShowStats: (v) => set({ showStats: v }),
      showFriends: true,
      setShowFriends: (v) => set({ showFriends: v }),
      podcastSpeed: 1,
      setPodcastSpeed: (v) => set({ podcastSpeed: v }),

      sidebarMode: "pins",
      setSidebarMode: (v) => set({ sidebarMode: v }),
    }),
    { name: "spotify-prefs", storage: dedupedStorage() },
  ),
);

// Sync with backend on startup
getAudioQuality()
  .then((q) => {
    if (q === "96" || q === "160" || q === "320") {
      usePrefsStore.setState({ audioQuality: q });
    }
  })
  .catch(() => {});

getAudioCacheLimit()
  .then((mb) => {
    if (typeof mb === "number" && mb > 0) {
      usePrefsStore.setState({ audioCacheLimitMb: mb });
    }
  })
  .catch(() => {});
