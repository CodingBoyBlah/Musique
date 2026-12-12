import { useCallback, useEffect, useRef, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { MotionConfig } from "framer-motion";
import Layout from "./components/layout/Layout";
import { Loader } from "./components/ui/Loader";
import { ThemeEngine } from "./components/ThemeEngine";
import { UpdatePrompt } from "./components/UpdatePrompt";

/* route level code splitting,  each page loads on first visit instead of all of  it landing in the initial bundle. cuts startup load on older machines
and keeps the heavy stuff (kuromoji/romanize via lyrics, charts, etc) off the
critical path. Home stays eager since it's the landing rou lazying it
ntoe to self: dont just add a flash */
import { registerRoutePreloaders, lazyRoute } from "./lib/prefetch";

const loadSettings = () => import("./pages/Settings");
const loadSearch = () => import("./pages/Search");
const loadLibrary = () => import("./pages/Library");
const loadPlaylists = () => import("./pages/Playlists");
const loadPlaylistPage = () => import("./pages/PlaylistPage");
const loadArtistPage = () => import("./pages/ArtistPage");
const loadAlbumPage = () => import("./pages/AlbumPage");
const loadPlayground = () => import("./pages/Playground");
const loadProfilePage = () => import("./pages/ProfilePage");
const loadShowPage = () => import("./pages/ShowPage");
const loadStatsPage = () => import("./pages/StatsPage");
const loadBrowse = () => import("./pages/Browse");
const loadRecents = () => import("./pages/RecentsPage");
const loadTrackPage = () => import("./pages/TrackPage");
const loadHomeSection = () => import("./pages/HomeSectionPage");
const loadBrowseSection = () => import("./pages/Browse").then((m) => ({ default: m.BrowseSectionPage }));

registerRoutePreloaders({
  settings: loadSettings,
  search: loadSearch,
  library: loadLibrary,
  playlists: loadPlaylists,
  playlist: loadPlaylistPage,
  artist: loadArtistPage,
  album: loadAlbumPage,
  playground: loadPlayground,
  profile: loadProfilePage,
  show: loadShowPage,
  stats: loadStatsPage,
  browse: loadBrowse,
  recents: loadRecents,
  track: loadTrackPage,
  "home-section": loadHomeSection,
});

const Settings = lazyRoute("settings", loadSettings);
const Search = lazyRoute("search", loadSearch);
const Library = lazyRoute("library", loadLibrary);
const Playlists = lazyRoute("playlists", loadPlaylists);
const PlaylistPage = lazyRoute("playlist", loadPlaylistPage);
const ArtistPage = lazyRoute("artist", loadArtistPage);
const AlbumPage = lazyRoute("album", loadAlbumPage);
const Playground = lazyRoute("playground", loadPlayground);
const ProfilePage = lazyRoute("profile", loadProfilePage);
const ShowPage = lazyRoute("show", loadShowPage);
const StatsPage = lazyRoute("stats", loadStatsPage);
const BrowsePage = lazyRoute("browse", loadBrowse);
const RecentsPage = lazyRoute("recents", loadRecents);
const TrackPage = lazyRoute("track", loadTrackPage);
const HomeSectionPage = lazyRoute("home-section", loadHomeSection);
const BrowseSectionPage = lazyRoute("browse-section", loadBrowseSection);
import { getCredentials, validateCredentials } from "./api/credentials";
import { useAuth } from "./hooks/useAuth";
import { useOwnKeysNudge } from "./hooks/useOwnKeysNudge";
import {
  setVolume,
  setMuted,
  playTrack,
  warmupPlayback,
  preloadTrack,
  retryPlayTrack,
  setPlaybackSpeed,
} from "./api/playback";
import {
  updateNowPlaying,
  requestNotificationPermission,
  showTrackNotification,
} from "./api/media";
import { startDiscordPresence } from "./lib/discordPresence";
import { useCredentialsStore } from "./store/credentials.store";
import { useAuthStore } from "./store/auth.store";
import { useUIStore } from "./store/ui.store";
import { setWindowEffect } from "./api/window";
import { getRecommendations } from "./api/spotify";
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { usePlayerStore } from "./store/player.store";
import { useQueueStore } from "./store/queue.store";
import { useSleepTimer } from "./store/sleepTimer.store";
import { useSpeedDialStore } from "./store/speedDial.store";
import { usePrefsStore } from "./store/prefs.store";
import { toast } from "./store/toast.store";
import { useInvalidateLibrary } from "./hooks/useLibrary";
import { startRadio, replenishQueue } from "./utils/radio";
import { trackStarted, trackCompleted } from "./utils/listenTracker";
import {
  transportPlay,
  transportPause,
  transportTogglePlay,
  transportNext,
  transportPrev,
} from "./hooks/usePlayerControls";
import { prefetchLyrics } from "./lib/prefetch";
import { lastfmNowPlaying, lastfmScrobble } from "./api/lastfm";
import { notePaused, notePlaying, shouldScrobble, startScrobble, type Scrobble } from "./lib/scrobble";
import { isEpisodeId } from "./utils/episode";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useJamSync } from "./hooks/useJamSync";
import { useNativeConnect } from "./hooks/useNativeConnect";
import { jamRole } from "./store/jam.store";
import { jamTrackEnded } from "./lib/jam";
import { cleanupAsyncListeners } from "./lib/asyncListeners";
import { isApple, useIsApple } from "./hooks/useProvider";
import { usePinsStore } from "./store/pins.store";

function AppInit() {
  const setFromCredentials = useCredentialsStore((s) => s.setFromCredentials);
  const setCredStatus = useCredentialsStore((s) => s.setStatus);
  useAuth();
  const isLoggedIn = useAuthStore((s) => s.loggedIn);
  const onEvent = usePlayerStore((s) => s.onEvent);

  const invalidateLibrary = useInvalidateLibrary();

  // spotify jam: session + the connect state spotify drives it with
  useJamSync(isLoggedIn);
  // the native engine's Spotify Connect device: transfers, skips, queue from other apps
  useNativeConnect();
  useOwnKeysNudge(isLoggedIn);

  // podcasts play at the chosen speed, music always at 1x. re-applied on every
  // track change so a song after an episode never comes out sped up
  const currentIdForSpeed = usePlayerStore((s) => s.currentId);
  const podcastSpeed = usePrefsStore((s) => s.podcastSpeed);
  useEffect(() => {
    const rate = isEpisodeId(currentIdForSpeed) ? podcastSpeed : 1;
    usePlayerStore.getState().setPlaybackRate(rate);
    setPlaybackSpeed(rate).catch(() => {});
  }, [currentIdForSpeed, podcastSpeed]);

  // a playlist (or the folder tree) changed on another device
  useEffect(() => {
    let off: (() => void) | null = null;
    let gone = false;
    listen("library:playlist-changed", () => {
      queryClient.invalidateQueries({ queryKey: ["library", "rootlist"] });
      queryClient.invalidateQueries({ queryKey: ["playlist"] });
    })
      .then((u) => (gone ? u() : (off = u)))
      .catch(() => {});
    return () => {
      gone = true;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const queryClient = useQueryClient();
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const upcoming = useQueueStore((s) => s.queue);
  const lastTrackId = useRef<string | null>(null);
  // tracks we already auto-retried on a fresh session after an `unavailable`
  // event, so a track that's genuinely dead can't loop forever. cleared per
  // track once it actually starts playing.

  // TO DO- on close cache the last song and on next startup play directly from the timestamp isntead of starting from 0
  const retriedUnavailable = useRef<Set<string>>(new Set());
  // last fm scrobble bookeeping for whatever's playing right now
  const scrobbleRef = useRef<Scrobble | null>(null);
  const preloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (preloadTimerRef.current) clearTimeout(preloadTimerRef.current);
    };
  }, []);

  // os notif permission
  useEffect(() => {
    if (usePrefsStore.getState().notifyOnTrack) {
      requestNotificationPermission().catch(() => {});
    }
  }, []);

  // discord rich presence mirrors the player store from here on
  useEffect(() => {
    startDiscordPresence();
  }, []);

  /* re assert the saved window material on mount (noddefault) a webview reload (HMR / dev ctrl+s) keeps the
native backdrop but blows away react state, so sync hereto keep the os material matching the stored choice - otherwise it flashes
   back to a bright default. */
  useEffect(() => {
    const effect = useUIStore.getState().windowEffect;
    setWindowEffect(effect).catch(() => {});
  }, []);

  /*  TODO- kill the default webview rightclick menu (dev artifact). our own context
   menus go through react onContextMenu which still fires fine */

  /* DONE */
  useEffect(() => {
    const block = (e: MouseEvent) => e.preventDefault();
    document.addEventListener("contextmenu", block);
    return () => document.removeEventListener("contextmenu", block);
  }, []);

  // startup: sync creds, auth status, volume
  useEffect(() => {
    /* load the creds, and then auto validate (helps unfetched data) and then cache */
    getCredentials()
      .then((c) => {
        setFromCredentials(c);
        if (c && c.is_custom && c.has_secret) {
          setCredStatus("validating");
          validateCredentials()
            .then((r) => setCredStatus(r.valid ? "valid" : "invalid"))
            .catch(() => setCredStatus("invalid"));
        } else {
          setCredStatus("valid");
        }
      })
      .catch(() => {});
    const { volume, muted } = usePlayerStore.getState();
    setVolume(volume).catch(() => {});
    setMuted(muted).catch(() => {});
  }, [setFromCredentials, setCredStatus]);

  /* pewarm the librespot session after login so the first play is instant, and prefetch
Home recs so they're cached before the user gets there
   (fixes the recs being slow to show up sometimes) */

  /* other use of caching  playlsits finish by 28 */
  useEffect(() => {
    if (isLoggedIn) {
      warmupPlayback().catch(() => {});
      queryClient
        .prefetchQuery({
          queryKey: ["recommendations", "home"],
          queryFn: () => getRecommendations(undefined, 16),
          staleTime: 10 * 60_000,
        })
        .catch(() => {});
    }
  }, [isLoggedIn, queryClient]);

  /* load (warm) lyrics for the now playing track plus the next few queued ones, so
  opening the panel (or the song changing) paints INSTTANLy with no spinner
  reruns on track/queue change; prefetchLyrics (dedupes) */
  useEffect(() => {
    if (currentTrack) prefetchLyrics(queryClient, currentTrack);
    upcoming.slice(0, 3).forEach((t) => prefetchLyrics(queryClient, t));
  }, [currentTrack, upcoming, queryClient]);

  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested((e) => {
      const { promptOnClose } = usePrefsStore.getState();
      const { isPlaying } = usePlayerStore.getState();
      if (promptOnClose && isPlaying) {
        e.preventDefault();
        useUIStore.getState().setQuitConfirmOpen(true);
      }
    });
    return () => {
      unlisten.then((u) => u()).catch(() => {});
    };
  }, []);

  const maybeScrobble = useCallback(() => {
    const s = scrobbleRef.current;
    if (s && shouldScrobble(s)) {
      lastfmScrobble(s.artist, s.track, s.album, s.startedAt);
      s.scrobbled = true;
    }
  }, []);

  // player events: update os control when track changed -+ fire notification
  const handlePlayerEvent = useCallback(
    (payload: unknown) => {
      if (!useAuthStore.getState().loggedIn) return;
      onEvent(payload);
      const isRemote = usePlayerStore.getState().isRemotePlayback;
      const msg = payload as { type: string; track_id?: string | null };

      // paused time doesn't count toward a scrobble
      const sc = scrobbleRef.current;
      if (sc && msg.type === "paused") notePaused(sc);
      if (sc && msg.type === "playing") notePlaying(sc);

      if (isRemote && msg.type !== "playing") {
        return;
      }

      /* in a jam spotify owns the queue: spirc advances, skips unplayable
         songs and preloads by itself, and the app's queue must not step in
         (it used to, and played its own next song over the jam's) */
      const inJam = !!jamRole();

      if (msg.type === "playing") {
        const { currentTrack } = usePlayerStore.getState();
        // it played so let it be autoretried again if it ever dies later
        if (msg.track_id) retriedUnavailable.current.delete(msg.track_id);
        if (currentTrack && !inJam) {
          replenishQueue(currentTrack).catch(() => {});
        }
        // in a jam the song can change under us before its metadata has
        // arrived; the jam effect below runs this once it has
        const isThisTrack =
          !inJam || !msg.track_id || currentTrack?.id === msg.track_id || !!currentTrack?.id.endsWith(`:${msg.track_id}`);
        if (currentTrack && isThisTrack && currentTrack.id !== lastTrackId.current) {
          // new track started = scrobble the previous one if it earned it
          maybeScrobble();
          lastTrackId.current = currentTrack.id;
          updateNowPlaying(currentTrack, 0);

          // Update dynamic speed dial
          const { contextId: activeContextId, contextUri: activeContextUri } = useQueueStore.getState();
          useSpeedDialStore.getState().recordTrack(currentTrack, activeContextId, activeContextUri);
          // behavioural signal for the taste engine
          trackStarted(currentTrack, "player", activeContextId);
          if (usePrefsStore.getState().notifyOnTrack)
            showTrackNotification(currentTrack).catch(() => {});

          // last.fm: set nowplaying + scrobblekeeping for this track
          // podcasts aren't scrobbles
          const isEpisode = isEpisodeId(currentTrack.id);
          const sc = startScrobble(currentTrack, Date.now(), isEpisode);
          scrobbleRef.current = sc;
          if (!isEpisode) lastfmNowPlaying(sc.artist, sc.track, sc.album);

            // Proactively preload next track so skips and transitions are instant
            if (preloadTimerRef.current) clearTimeout(preloadTimerRef.current);
            preloadTimerRef.current = null;
            const next = inJam ? null : useQueueStore.getState().peek(currentTrack);
            if (next) {
              preloadTimerRef.current = setTimeout(() => {
                preloadTimerRef.current = null;
                const playing = usePlayerStore.getState().currentTrack;
                if (!jamRole() && playing?.id === currentTrack.id && useQueueStore.getState().peek(playing)?.id === next.id) {
                  preloadTrack(next.id).catch(() => {});
                  // Apple Music starts a cold track in about a second; the one after next is
                  // fetched too, so skipping twice in a row is as instant as skipping once
                  const after = useQueueStore.getState().queue[1];
                  if (isApple() && after && after.id !== next.id) preloadTrack(after.id).catch(() => {});
                }
              }, 0);
            }
          }
        }

      if (inJam && (msg.type === "unavailable" || msg.type === "time_to_preload_next_track")) {
        if (msg.type === "unavailable") {
          toast.error("Can't play this song here. The Jam moves on.");
          // the native engine has no spirc to move on for it
          jamTrackEnded(msg.track_id);
        }
        return;
      }

      if (msg.type === "unavailable") {
        /* librespot connected but the track didn't load. usually transient: a
       session when audio key has requests time out (in-session retries
       cant dig out, a fresh session can, try re BUILD) so if it's the CURRENT track and
       we haven't retried yet, reBUILD the session and try once more. only a
       real availability block (or a failure that survives the fresh session
       retry) actually shows the toast. */
        const { currentTrack } = usePlayerStore.getState();
        const tid = msg.track_id ?? currentTrack?.id ?? null;
        const isCurrent = !!tid && !!currentTrack && currentTrack.id === tid;
        if (isCurrent && tid && !retriedUnavailable.current.has(tid)) {
          retriedUnavailable.current.add(tid);
          retryPlayTrack(tid).catch(() => {
            toast.error("Can't play this track. Try another.");
          });
        } else if (isCurrent) {
          toast.error("Can't play this track. Skipping to next.");
          const next = useQueueStore.getState().advance(currentTrack);
          if (next) {
            usePlayerStore.getState().setCurrentTrack(next);
            usePlayerStore.getState().setPlaying(true);
            playTrack(next.id).catch(() => {});
            replenishQueue(next).catch(() => {});
          }
        }
        /* not the current track (failed preload, say) = ignore. never tear the
       session down while something else is playing. */
      }

      if (msg.type === "time_to_preload_next_track") {
        // preload the next queued track for (gapless) transitions
        const { currentTrack } = usePlayerStore.getState();
        const next = useQueueStore.getState().peek(currentTrack);
        if (next) {
          preloadTrack(next.id).catch(() => {});
        }
        if (currentTrack) {
          replenishQueue(currentTrack).catch(() => {});
        }
      }

      if (msg.type === "end_of_track") {
        maybeScrobble();
        const { currentTrack, setCurrentTrack } = usePlayerStore.getState();
        trackCompleted(currentTrack);
        if (inJam) return jamTrackEnded(msg.track_id);
        const next = useQueueStore.getState().advance(currentTrack);
        // sleep timer "end of track": line up the next song but stay quiet
        if (useSleepTimer.getState().consumeEndOfTrack()) {
          if (next) setCurrentTrack(next);
          usePlayerStore.getState().setPlaying(false);
          toast("Sleep timer: playback stopped");
          return;
        }
        if (next) {
          setCurrentTrack(next);
          usePlayerStore.getState().setPlaying(true);
          playTrack(next.id).catch(() => {});
          replenishQueue(next).catch(() => {});
        } else {
          startRadio(currentTrack);
        }
      }

      /* DONE, FIX limiter fetching TODO - DONE */
    },
    [onEvent, maybeScrobble],
  );

  // librespot player events
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let gone = false;
    listen("player:event", (e) => handlePlayerEvent(e.payload))
      .then((u) => {
        if (gone) u();
        else unlisten = u;
      })
      .catch(() => {});
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [handlePlayerEvent]);

  /* jam: the song changed under us (the host skipped, the next one in the
     jam's queue came up) and its metadata has just arrived. run the
     new-song bookkeeping - notification, now playing, scrobble - for it */
  const nowPlayingId = usePlayerStore((s) => s.currentTrack?.id ?? null);
  useEffect(() => {
    if (!jamRole() || !nowPlayingId || nowPlayingId === lastTrackId.current) return;
    if (!usePlayerStore.getState().isPlaying) return;
    handlePlayerEvent({ type: "playing", track_id: nowPlayingId });
  }, [nowPlayingId, handlePlayerEvent]);

  // library sync events. `library:updated` fires as each part of a sync lands
  // (liked, playlists, ...), so a first sync fills the library in piece by
  // piece instead of showing nothing until the slowest endpoint is done
  useEffect(() => {
    return cleanupAsyncListeners([
      listen("library:synced", () => invalidateLibrary()),
      listen("library:updated", () => invalidateLibrary()),
    ]);
  }, [invalidateLibrary]);

  /* Apple Music pins sync both ways: pins made here are written through as
     they happen, and Apple's list is read in when the account's pins load
     (pins.store), after each library sync, and when the window comes back to
     the front - so a pin made or dropped in Apple Music shows up here too */
  const appleSignedIn = useIsApple() && isLoggedIn;
  useEffect(() => {
    if (!appleSignedIn) return;
    const read = () => void usePinsStore.getState().syncApple();
    let lastFocusRead = Date.now();
    const onFocus = () => {
      if (Date.now() - lastFocusRead < 60_000) return;
      lastFocusRead = Date.now();
      read();
    };
    window.addEventListener("focus", onFocus);
    const off = cleanupAsyncListeners([listen("library:synced", read)]);
    return () => {
      window.removeEventListener("focus", onFocus);
      off();
    };
  }, [appleSignedIn]);

  // a page the backend answered from its stored copy (home feed, album,
  // artist, show, profile) gets the refetched copy here, under the page's own
  // query key, when it comes back different
  useEffect(() => {
    return cleanupAsyncListeners([
      listen<{ key: unknown[]; data: unknown }>("query:fresh", (e) =>
        queryClient.setQueryData(e.payload.key, e.payload.data)),
    ]);
  }, [queryClient]);

  // os media control events (tray menu for now)
  useEffect(() => {
    return cleanupAsyncListeners([
      listen("media:play", () => transportPlay()),
      listen("media:pause", () => transportPause()),
      listen("media:stop", () => transportPause()),
      listen("media:toggle", () => transportTogglePlay()),
      listen("media:next", () => transportNext()),
      listen("media:prev", () => transportPrev()),
    ]);
  }, []);

  return null;
}

export default function App() {
  return (
    // reducedMotion="user": every framer transform animation in the app honours
    // the OS "reduce motion" setting, keeping only opacity/colour changes.
    <MotionConfig reducedMotion="user">
    <BrowserRouter future={{ v7_startTransition: true }}>
      <AppInit />
      <ThemeEngine />
      <UpdatePrompt />
      <Routes>
        <Route path="/" element={<Layout />}>
          {/* Home renders in Layout, kept alive between visits (HomeStage) */}
          <Route index element={null} />
          {/* suspense fallback covers the quick lazy chunk fetch on first
              visit to a route --- later visits are instant (chunks cached) */}
          <Route
            path="settings"
            element={
              <Suspense fallback={<Loader />}>
                <Settings />
              </Suspense>
            }
          />
          <Route
            path="search"
            element={
              <Suspense fallback={<Loader />}>
                <Search />
              </Suspense>
            }
          />

          <Route
            path="library"
            element={
              <Suspense fallback={<Loader />}>
                <Library />
              </Suspense>
            }
          />
          <Route
            path="playlist/:id"
            element={
              <Suspense fallback={<Loader />}>
                <PlaylistPage />
              </Suspense>
            }
          />
          <Route
            path="playlists"
            element={
              <Suspense fallback={<Loader />}>
                <Playlists />
              </Suspense>
            }
          />
          <Route
            path="artist/:id"
            element={
              <Suspense fallback={<Loader />}>
                <ArtistPage />
              </Suspense>
            }
          />
          <Route
            path="album/:id"
            element={
              <Suspense fallback={<Loader />}>
                <AlbumPage />
              </Suspense>
            }
          />
          <Route
            path="profile"
            element={
              <Suspense fallback={<Loader />}>
                <ProfilePage />
              </Suspense>
            }
          />
          <Route
            path="show/:id"
            element={
              <Suspense fallback={<Loader />}>
                <ShowPage />
              </Suspense>
            }
          />
          <Route
            path="stats"
            element={
              <Suspense fallback={<Loader />}>
                <StatsPage />
              </Suspense>
            }
          />
          <Route
            path="user/:id"
            element={
              <Suspense fallback={<Loader />}>
                <ProfilePage />
              </Suspense>
            }
          />
          <Route
            path="playground"
            element={
              <Suspense fallback={<Loader />}>
                <Playground />
              </Suspense>
            }
          />
          <Route
            path="home/section/:id"
            element={
              <Suspense fallback={<Loader />}>
                <HomeSectionPage />
              </Suspense>
            }
          />
          <Route
            path="track/:id"
            element={
              <Suspense fallback={<Loader />}>
                <TrackPage />
              </Suspense>
            }
          />
          <Route
            path="recents"
            element={
              <Suspense fallback={<Loader />}>
                <RecentsPage />
              </Suspense>
            }
          />
          <Route
            path="browse"
            element={
              <Suspense fallback={<Loader />}>
                <BrowsePage />
              </Suspense>
            }
          />
          <Route
            path="browse/:id"
            element={
              <Suspense fallback={<Loader />}>
                <BrowsePage />
              </Suspense>
            }
          />
          <Route
            path="browse/section/:id"
            element={
              <Suspense fallback={<Loader />}>
                <BrowseSectionPage />
              </Suspense>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
    </MotionConfig>
  );
}
