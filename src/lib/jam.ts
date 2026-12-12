/* spotify jam, the way spotify's own clients do it.

a jam is spotify's queue, not ours. social-connect drives this device's
connect player (spirc) like any connect remote would: it transfers the jam
here, relays every skip and pause, and every song anyone adds. so while in a
jam:

- what's playing and what's next come from spirc ("connect:state"), and the
  app's own queue steps aside (no advancing it at the end of a track, no radio)
- the host's controls drive spirc directly; social-connect sees the host's
  device change and brings everyone else along
- a guest's skip / add / play goes to the jam (jamCommand), not their own
  player. their pause is theirs alone, and resuming rejoins the jam where it
  has got to (spirc's jam hold). with "queue only" on, guests can only add

every jam branch in the transport, the queue store and playTrack lands here.

on the native engine there is no spirc: its connect device hands what
social-connect sends it to useNativeConnect, and the native section at the
bottom keeps the same `connect` state from those commands and plays it on the
local player. a native host is the other way round (see the last section):
the app's own queue is the jam's, its device publishes it, and guests' edits
arrive as connect commands that change it. */

import type { TrackItem } from "../types/spotify";
import {
  connectAddToQueue, connectLoadTracks, connectNext, connectPrev, connectSetRepeat,
  connectSetShuffle, connectSkipTo, getConnectState, jamHold, jamLoadPaused, nativeConnectQueue,
  pausePlayback, playLocal, resumePlayback, seekPlayback, type ConnectQueueEntry, type ConnectState,
  type NativeQueueEntry,
} from "../api/playback";
import { getTracksMetadata } from "../api/internal";
import { jamCommand, type JamCommand } from "../api/social";
import { jamRole, nativeHost, useJamStore } from "../store/jam.store";
import { usePlayerStore } from "../store/player.store";
import { useQueueStore } from "../store/queue.store";
import { toast } from "../store/toast.store";
import { errMsg } from "./err";
import { isEpisodeId } from "../utils/episode";

// the most spotify keeps queued ahead, so the most worth handing it
const MAX_LOAD = 100;

export const idToUri = (id: string): string => (isEpisodeId(id) ? id : `spotify:track:${id}`);

// connect speaks uris, the app bare track ids (episodes keep their prefix)
export function uriToId(uri: string): string | null {
  if (uri.startsWith("spotify:episode:")) return uri;
  if (uri.startsWith("spotify:track:")) return uri.slice("spotify:track:".length);
  return null;
}

const fail = (what: string) => (e: unknown) => toast.error(`${what}: ${errMsg(e)}`);

// ── mirroring spirc ──────────────────────────────────────────────────────

const inflight = new Set<string>();

// track rows for jam queue uris, fetched once each
export async function ensureMeta(ids: string[]): Promise<void> {
  const { meta, addMeta } = useJamStore.getState();
  const missing = [...new Set(ids)].filter((id) => !meta[id] && !inflight.has(id));
  if (missing.length === 0) return;
  missing.forEach((id) => inflight.add(id));
  try {
    addMeta(await getTracksMetadata(missing));
  } catch {
    /* rows without metadata just aren't shown */
  } finally {
    missing.forEach((id) => inflight.delete(id));
  }
}

function positionOf(state: ConnectState): number {
  const drift = state.is_playing && !state.is_paused ? Math.max(0, Date.now() - state.timestamp) : 0;
  return Math.max(0, state.position_ms + Math.min(drift, 60 * 60 * 1000));
}

/* put what spotify is playing on this device into the player bar. `force`
   skips the grace period after a local action (used to undo an optimistic
   now-playing that turned into a queue add) */
async function syncNowPlaying(state: ConnectState, force = false): Promise<void> {
  const currentId = state.track ? uriToId(state.track.uri) : null;
  if (!currentId) return;
  await ensureMeta([currentId]);

  const latest = useJamStore.getState();
  // a newer state landed while the metadata loaded
  if (latest.connect !== state && !force) return;
  if (!force && Date.now() - latest.localActionAt < 1500) return;

  const player = usePlayerStore.getState();
  if (player.currentTrack?.id === currentId) return;
  const track = latest.meta[currentId];
  if (!track) return;
  player.setCurrentTrack(track);
  usePlayerStore.getState().setPosition(positionOf(state));
}

export function applyConnectState(state: ConnectState): void {
  const jam = useJamStore.getState();
  jam.setConnect(state);
  if (!jam.session || !state.active) return;
  syncNowPlaying(state).catch(() => {});
  const upcoming = state.next.slice(0, 40).map((e) => uriToId(e.uri)).filter((id): id is string => !!id);
  ensureMeta(upcoming).catch(() => {});
}

export async function refreshConnectState(force = false): Promise<void> {
  if (nativeEngine) return nativeResync(force);
  const state = await getConnectState().catch(() => null);
  if (!state) return;
  useJamStore.getState().setConnect(state);
  if (useJamStore.getState().session && state.active) await syncNowPlaying(state, force);
}

// ── transport ────────────────────────────────────────────────────────────

function sessionId(): string | null {
  return useJamStore.getState().session?.session_id ?? null;
}

// a guest in a "queue only" jam can add songs and nothing else
function guestMayControl(what: string): boolean {
  const s = useJamStore.getState().session;
  if (s && !s.is_host && s.queue_only_mode) {
    toast(`Only the host can ${what} in this Jam`);
    return false;
  }
  return true;
}

function send(command: JamCommand, what: string): Promise<void> {
  const sid = sessionId();
  if (!sid) return Promise.resolve();
  return jamCommand(sid, command).catch((e) => {
    fail(`Couldn't ${what}`)(e);
    throw e;
  });
}

export function jamSetPlaying(play: boolean): void {
  const p = usePlayerStore.getState();
  p.setTargetState(play ? "playing" : "paused");
  p.setPlaying(play);
  if (jamRole() === "guest") {
    // spotify: a guest's pause is just theirs. coming back rejoins the jam
    // where it is now, not where they left it
    useJamStore.getState().setHeld(!play);
    jamHold(!play).catch(fail(play ? "Couldn't rejoin the Jam" : "Couldn't pause"));
    if (nativeEngine) nativeHold(!play);
    return;
  }
  // the host's pause is the jam's pause: spirc reports it, everyone follows
  (play ? resumePlayback() : pausePlayback()).catch(fail(play ? "Couldn't resume" : "Couldn't pause"));
}

export function jamNext(): void {
  if (jamRole() === "host") {
    connectNext().catch(fail("Couldn't skip"));
    return;
  }
  if (!guestMayControl("skip")) return;
  send({ endpoint: "skip_next" }, "skip").catch(() => {});
}

export function jamPrev(): void {
  const { positionMs } = usePlayerStore.getState();
  if (jamRole() === "host") {
    if (positionMs > 3000) seekPlayback(0).catch(() => {});
    else connectPrev().catch(fail("Couldn't go back"));
    return;
  }
  if (!guestMayControl("skip")) return;
  if (positionMs > 3000) send({ endpoint: "seek_to", value: 0 }, "restart the song").catch(() => {});
  else send({ endpoint: "skip_prev" }, "go back").catch(() => {});
}

export function jamSeek(ms: number): void {
  if (jamRole() === "host") {
    usePlayerStore.getState().setPosition(ms);
    seekPlayback(ms).catch(() => {});
    return;
  }
  if (!guestMayControl("seek")) return;
  usePlayerStore.getState().setPosition(ms);
  send({ endpoint: "seek_to", value: Math.max(0, Math.floor(ms)) }, "seek").catch(() => {});
}

export function jamToggleShuffle(): void {
  if (jamRole() !== "host") {
    toast("Only the host can shuffle a Jam");
    return;
  }
  const on = !useJamStore.getState().connect?.shuffle;
  connectSetShuffle(on).catch(fail("Couldn't change shuffle"));
}

export function jamCycleRepeat(): void {
  if (jamRole() !== "host") {
    toast("Only the host can change repeat in a Jam");
    return;
  }
  const c = useJamStore.getState().connect;
  // off -> context -> track -> off, like everywhere else
  const [context, track] = c?.repeat_track ? [false, false] : c?.repeat_context ? [false, true] : [true, false];
  connectSetRepeat(context, track).catch(fail("Couldn't change repeat"));
}

export function jamEnqueue(track: TrackItem): void {
  const done = () => toast(`Added to the Jam: ${track.name}`);
  if (jamRole() === "host") {
    connectAddToQueue(track.id).then(done).catch(fail("Couldn't add to the Jam"));
    return;
  }
  send({ endpoint: "add_to_queue", track: { uri: idToUri(track.id) } }, "add to the Jam").then(done).catch(() => {});
}

// a queue row clicked: jump ahead to it
export function jamSkipTo(id: string): void {
  if (jamRole() === "host") {
    connectSkipTo(id).catch(fail("Couldn't play that"));
    return;
  }
  if (!guestMayControl("change the song")) return;
  send({ endpoint: "skip_next", track: { uri: idToUri(id) } }, "play that").catch(() => {});
}

/* something was picked to play (a track row, an album's play button, ...).
   the callers have already put it in the app's queue via playContext and
   shown it as now playing; `id` is the track to start. */
export function jamPlay(id: string): Promise<void> {
  const upcoming = useQueueStore.getState().queue.map((t) => t.id);
  const ids = [id, ...upcoming.filter((u) => u !== id)].slice(0, MAX_LOAD);
  useJamStore.getState().markLocalAction();

  if (jamRole() === "host") {
    // the host's music is the jam's: load the whole list into spirc so it is
    // what the jam hears next, not just this one song
    return connectLoadTracks(ids, 0, 0, true, false).catch((e) => {
      fail("Couldn't play that")(e);
      refreshConnectState(true);
    });
  }

  const undo = () => refreshConnectState(true);
  const track = usePlayerStore.getState().currentTrack;
  if (useJamStore.getState().session?.queue_only_mode) {
    // spotify: in a queue-only jam, picking a song adds it
    if (track?.id === id) jamEnqueue(track);
    else send({ endpoint: "add_to_queue", track: { uri: idToUri(id) } }, "add to the Jam").then(() => toast("Added to the Jam")).catch(() => {});
    return undo();
  }
  return send(
    {
      endpoint: "play",
      context: { pages: [{ tracks: ids.map((t) => ({ uri: idToUri(t) })) }] },
      options: { skip_to: { track_index: 0 } },
    },
    "play that in the Jam",
  ).catch(() => undo());
}

/* the host starting a jam: hand spirc the app's queue first so the jam starts
   with it (and guests see what's coming), keeping the song that's playing */
export async function seedJamFromLocal(): Promise<void> {
  // the native device already publishes the app's queue
  if (nativeEngine) return;
  const p = usePlayerStore.getState();
  if (!p.currentTrack) return;
  const queue = useQueueStore.getState().queue.map((t) => t.id);
  const ids = [p.currentTrack.id, ...queue.filter((id) => id !== p.currentTrack!.id)].slice(0, MAX_LOAD);
  await connectLoadTracks(ids, 0, p.positionMs, p.isPlaying, true);
}

// back to the app's own queue: a guest's music stops with the jam
export async function leftJam(wasHost: boolean): Promise<void> {
  const jam = useJamStore.getState();
  const held = jam.held;
  jam.setSession(null);
  if (nativeEngine) {
    // nothing fetches the native device's jam state afresh; the next jam
    // starts clean, and a song still loading doesn't start after leaving
    jam.setConnect(null);
    nativePlayed = [];
    ++nativeStarts;
  }
  if (held) await jamHold(false).catch(() => {});
  if (!wasHost) {
    usePlayerStore.getState().setPlaying(false);
    await pausePlayback().catch(() => {});
  }
}

// ── native engine (guest) ────────────────────────────────────────────────
//
// what librespot's spirc does for a jam guest, kept here from the connect
// commands social-connect sends the native device: the jam's track and queue
// in `connect`, played on the local player. the rust side only remembers the
// guest's hold, so the host's pause/resume/seek leave a held guest alone.

let nativeEngine = false;
// the last few songs the jam played here, for a relayed skip_prev
let nativePlayed: string[] = [];
// bumped by every start, so a slow one never plays over a newer command
let nativeStarts = 0;

export function setJamEngine(native: boolean): void {
  nativeEngine = native;
  useJamStore.getState().setNative(native);
}

// a native jam guest (a native host keeps the app's own queue)
export const isNativeJam = (): boolean => nativeEngine && !!useJamStore.getState().session && !nativeHost();

const entry = (id: string, provider = "context", queuedBy: string | null = null): ConnectQueueEntry => ({
  uri: idToUri(id), uid: "", provider, queued_by: queuedBy,
});

function setNativeConnect(patch: Partial<ConnectState>): ConnectState {
  const prev = useJamStore.getState().connect;
  const next: ConnectState = {
    active: true, context_uri: "", track: null, next: [], is_playing: false, is_paused: true,
    position_ms: 0, timestamp: Date.now(), duration_ms: 0, shuffle: false, repeat_context: false,
    repeat_track: false, jam_mode: true,
    ...prev, ...patch,
  };
  useJamStore.getState().setConnect(next);
  ensureMeta(next.next.slice(0, 40).map((e) => uriToId(e.uri)).filter((id): id is string => !!id)).catch(() => {});
  return next;
}

// the jam's song in the player bar. false when a newer start took over meanwhile
async function nativeShow(id: string, positionMs: number, start: number): Promise<boolean> {
  await ensureMeta([id]);
  let track: TrackItem | undefined = useJamStore.getState().meta[id];
  // another caller's fetch of the same song may still be out
  if (!track) {
    track = (await getTracksMetadata([id]).catch(() => []))[0];
    if (track) useJamStore.getState().addMeta([track]);
  }
  if (start !== nativeStarts) return false;
  const player = usePlayerStore.getState();
  if (track && player.currentTrack?.id !== id) player.setCurrentTrack(track);
  player.setPosition(positionMs);
  return true;
}

// play the jam's song here, unless the guest is holding
async function nativeStart(id: string, positionMs: number, paused: boolean): Promise<void> {
  const start = ++nativeStarts;
  const wasLoaded = usePlayerStore.getState().currentTrack?.id === id;
  const prev = useJamStore.getState().connect?.track;
  const prevId = prev ? uriToId(prev.uri) : null;
  if (prevId && prevId !== id) nativePlayed = [...nativePlayed, prevId].slice(-20);
  setNativeConnect({
    track: entry(id), position_ms: positionMs, timestamp: Date.now(), is_playing: !paused, is_paused: paused,
  });
  if (!(await nativeShow(id, positionMs, start)) || useJamStore.getState().held) return;
  if (paused) {
    // loaded, not just shown: the host's resume and seek act on what's loaded
    const player = usePlayerStore.getState();
    player.setPlaying(false);
    player.setTargetState("paused");
    await jamLoadPaused(id, positionMs).catch(() => {});
    return;
  }
  // the player only moves a song it has loaded when asked for somewhere
  // past 0, so a restart (back, or a skip to the same song) seeks first
  if (wasLoaded && positionMs === 0) await seekPlayback(0).catch(() => {});
  await playLocal(id, positionMs).catch(() => {});
}

// the queue's next song becomes the jam's song (a relayed skip, or the end)
function nativeAdvance(): void {
  const [head, ...rest] = useJamStore.getState().connect?.next ?? [];
  const id = head ? uriToId(head.uri) : null;
  if (!id) return;
  setNativeConnect({ next: rest });
  nativeStart(id, 0, false).catch(() => {});
}

export type NativeJamMsg =
  | { action: "transfer" | "play"; track_id: string | null; position_ms: number; paused: boolean; context_uri: string | null; queue: string[] }
  | { action: "set_queue"; tracks: Array<{ id: string; uri: string; uid: string; provider: string; queued_by: string | null }>; queue_revision?: string | null }
  | { action: "queue"; track_id: string; queued_by?: string | null }
  | { action: "skip_to"; track_id: string }
  | { action: "next" | "prev" }
  | { action: "state"; playing?: boolean | null; position_ms?: number | null }
  | { action: "options"; shuffle?: boolean | null; repeat_context?: boolean | null; repeat_track?: boolean | null };

/* a command the native device took while in a jam. returns whether it was the
   jam's to handle; outside a jam everything follows the device's usual path */
export function nativeJamCommand(msg: NativeJamMsg): boolean {
  // a host's commands change the app's queue, like any remote's
  if (!useJamStore.getState().session || nativeHost()) return false;
  switch (msg.action) {
    case "transfer":
    case "play": {
      if (!msg.track_id) return true;
      const id = msg.track_id;
      const at = msg.queue.indexOf(id);
      const after = (at >= 0 ? msg.queue.slice(at + 1) : msg.queue).filter((q) => q !== id);
      // a transfer carries the jam's whole queue; songs people added keep who added them
      const queued = new Map((useJamStore.getState().connect?.next ?? []).filter((e) => e.provider === "queue").map((e) => [e.uri, e]));
      setNativeConnect({ next: after.map((q) => queued.get(idToUri(q)) ?? entry(q)), context_uri: msg.context_uri ?? "" });
      nativeStart(id, msg.position_ms, msg.paused).catch(() => {});
      return true;
    }
    case "set_queue":
      setNativeConnect({ next: msg.tracks.map((t) => ({ uri: t.uri, uid: t.uid, provider: t.provider, queued_by: t.queued_by })) });
      return true;
    case "queue": {
      // after what people added already, before the jam's own list
      const next = [...(useJamStore.getState().connect?.next ?? [])];
      let at = 0;
      while (at < next.length && next[at].provider === "queue") at++;
      next.splice(at, 0, entry(msg.track_id, "queue", msg.queued_by ?? null));
      setNativeConnect({ next });
      return true;
    }
    case "skip_to": {
      const next = useJamStore.getState().connect?.next ?? [];
      const at = next.findIndex((e) => uriToId(e.uri) === msg.track_id);
      setNativeConnect({ next: at >= 0 ? next.slice(at + 1) : next });
      nativeStart(msg.track_id, 0, false).catch(() => {});
      return true;
    }
    case "next":
      nativeAdvance();
      return true;
    case "prev": {
      const c = useJamStore.getState().connect;
      const back = nativePlayed.pop();
      const current = c?.track ? uriToId(c.track.uri) : null;
      if (!back) {
        if (current) nativeStart(current, 0, false).catch(() => {});
        return true;
      }
      // the song we leave goes back on top of the queue, not onto the history
      setNativeConnect({ next: c?.track ? [c.track, ...c.next] : c?.next ?? [], track: null });
      nativeStart(back, 0, false).catch(() => {});
      return true;
    }
    case "state": {
      // the host paused, resumed or sought. the rust side did it (or, while
      // held, didn't); the clock a held guest rejoins on follows either way
      const c = useJamStore.getState().connect;
      if (!c) return true;
      const playing = msg.playing ?? (c.is_playing && !c.is_paused);
      setNativeConnect({ position_ms: msg.position_ms ?? positionOf(c), timestamp: Date.now(), is_playing: playing, is_paused: !playing });
      return true;
    }
    case "options":
      setNativeConnect({
        ...(typeof msg.shuffle === "boolean" ? { shuffle: msg.shuffle } : {}),
        ...(typeof msg.repeat_context === "boolean" ? { repeat_context: msg.repeat_context } : {}),
        ...(typeof msg.repeat_track === "boolean" ? { repeat_track: msg.repeat_track } : {}),
      });
      return true;
  }
}

/* the guest's own pause. holding keeps the jam's clock running from here;
   letting go walks it forward over the songs that played meanwhile and joins
   in where the jam has got to */
function nativeHold(hold: boolean): void {
  const c = useJamStore.getState().connect;
  if (hold) {
    ++nativeStarts; // a song still loading doesn't start over the pause
    if (c) setNativeConnect({ position_ms: positionOf(c), timestamp: Date.now() });
    pausePlayback().catch(() => {});
    return;
  }
  if (!c?.track) {
    // nothing heard from the jam yet: carry on with what's loaded
    const p = usePlayerStore.getState();
    if (p.currentTrack) playLocal(p.currentTrack.id, p.positionMs).catch(() => {});
    return;
  }
  let id = uriToId(c.track.uri);
  let position = positionOf(c);
  let next = c.next;
  const meta = useJamStore.getState().meta;
  while (id && next.length > 0) {
    const length = meta[id]?.duration_ms ?? 0;
    if (!length || position < length) break;
    position -= length;
    nativePlayed = [...nativePlayed, id].slice(-20);
    id = uriToId(next[0].uri);
    next = next.slice(1);
  }
  if (!id) return;
  const state = setNativeConnect({ next, track: entry(id), position_ms: position, timestamp: Date.now() });
  const start = ++nativeStarts;
  const rejoin = id;
  const jamPaused = !state.is_playing || state.is_paused;
  if (jamPaused) {
    // the jam itself is paused: wait there with its song loaded for the host's resume
    const player = usePlayerStore.getState();
    player.setPlaying(false);
    player.setTargetState("paused");
    toast("The Jam is paused");
  }
  nativeShow(rejoin, position, start)
    .then((current) => (!current ? undefined : jamPaused ? jamLoadPaused(rejoin, position) : playLocal(rejoin, position)))
    .catch(() => {});
}

/* `trackId` ended (or couldn't play) here: the next in the jam's queue, as
   spirc would. only when it is still the jam's song; a stale event, or one
   racing a relayed skip at the boundary, mustn't move the jam on twice */
export function jamTrackEnded(trackId: string | null | undefined): void {
  if (!isNativeJam() || useJamStore.getState().held || !trackId) return;
  const current = useJamStore.getState().connect?.track;
  const currentId = current ? uriToId(current.uri) : null;
  if (currentId && (currentId === trackId || currentId.endsWith(`:${trackId}`))) nativeAdvance();
}

/* the native device has no connect state to fetch. what the jam is doing is
   `connect` as its commands left it, else (the handover beat the join's
   answer) what the player and the app's queue hold right now */
async function nativeResync(force: boolean): Promise<void> {
  const jam = useJamStore.getState();
  if (!jam.session || nativeHost()) return;
  if (jam.connect?.track) {
    await syncNowPlaying(jam.connect, force);
    return;
  }
  const p = usePlayerStore.getState();
  if (!p.currentTrack) return;
  setNativeConnect({
    track: entry(p.currentTrack.id),
    next: useQueueStore.getState().queue.map((t) => entry(t.id)),
    position_ms: p.positionMs,
    timestamp: Date.now(),
    is_playing: p.isPlaying,
    is_paused: !p.isPlaying,
  });
}

// ── native engine (host) ─────────────────────────────────────────────────
//
// nothing to mirror: the app's queue is the jam's. its device publishes it
// (prev/next_tracks in its connect state, native/connect.rs) whenever it
// changes, and guests' edits come back as connect commands (add_to_queue,
// set_queue, skip, ...) that useNativeConnect applies like any remote's. what
// the queue store doesn't keep is kept here, per entry object: the uid remotes
// name it by, whether it was queued (not the playing list), and who queued it.

interface Tag { uid: string; queued: boolean; by: string | null }
const tags = new WeakMap<TrackItem, Tag>();
let uidSeq = 0;

function tagOf(t: TrackItem): Tag {
  let tag = tags.get(t);
  if (!tag) {
    tag = { uid: `musique-${++uidSeq}`, queued: false, by: null };
    tags.set(t, tag);
  }
  return tag;
}

// who queued an entry, as the jam's member id (the queue panel shows them)
export const queuedBy = (t: TrackItem): string | null => (useJamStore.getState().session ? tags.get(t)?.by ?? null : null);

// NEXT_CARRIED in native/connect.rs: the window guests see, and edit
const PUBLISHED = 80;

const me = (): string | null =>
  useJamStore.getState().session?.members.find((m) => m.is_current_user)?.id ?? null;

/* a song added to the jam this device hosts: after what people added before
   it, ahead of the playing list, as spotify queues. `by` is the guest who
   added it; none is this account */
export function nativeHostEnqueue(track: TrackItem, by: string | null = null): void {
  const row = { ...track, queued: true as const };
  tags.set(row, { uid: `musique-${++uidSeq}`, queued: true, by: by ?? me() });
  const q = useQueueStore.getState().queue;
  let at = 0;
  while (at < q.length && tags.get(q[at])?.queued) at++;
  // the caller (a track row's +, a menu) says it was added
  useQueueStore.getState().setQueue([...q.slice(0, at), row, ...q.slice(at)]);
}

export type SetQueueRow = { id: string; uid: string; provider: string; queued_by: string | null };

// the uids of the next tracks as last published: what a remote's set_queue can rearrange
let published = new Set<string>();
// the same for the last few publishes, by queue_revision: an edit names the one it saw
const revisions = new Map<string, Set<string>>();

/* a remote replaced what comes next (a jam guest reordered or removed songs):
   the next tracks it saw published. it may be a beat behind the queue, so
   only entries it saw can go (a song the player has moved on to, or one
   since played, is not added back), and what it never saw (episodes, a song
   queued meanwhile, the queue past the window) stays where it was */
export async function nativeSetQueue(rows: SetQueueRow[], revision?: string | null): Promise<void> {
  const base = (revision && revisions.get(revision)) || published;
  const known = (items: TrackItem[]) => new Set(items.map((t) => tagOf(t).uid));
  const played = () => {
    const current = usePlayerStore.getState().currentTrack;
    return known([...useQueueStore.getState().history, ...(current ? [current] : [])]);
  };
  const before = known(useQueueStore.getState().queue);
  const fresh = rows.filter((r) => !r.uid || (!before.has(r.uid) && !played().has(r.uid)));
  const missing = [...new Set(fresh.map((r) => r.id))];
  const fetched = missing.length ? await getTracksMetadata(missing).catch(() => []) : [];
  const byId = new Map(fetched.map((t) => [t.id, t]));

  // the queue as it is now, after the metadata wait
  const queue = useQueueStore.getState().queue;
  const gone = played();
  const byUid = new Map(queue.map((t) => [tagOf(t).uid, t]));
  const placed = rows.flatMap((r) => {
    if (r.uid && gone.has(r.uid)) return [];
    const kept = r.uid ? byUid.get(r.uid) : undefined;
    const found = byId.get(r.id);
    const track = kept ?? (found && (!r.uid || !before.has(r.uid)) ? { ...found } : null);
    if (!track) return [];
    const tag = tagOf(track);
    if (!kept && r.uid) tag.uid = r.uid;
    tag.queued = r.provider === "queue";
    tag.by = tag.queued ? r.queued_by ?? tag.by : null;
    return [track];
  });
  const named = new Set(placed);
  // published entries are slots the edit fills in its order; the rest keep their place
  const seen = (t: TrackItem) => base.has(tagOf(t).uid) && !named.has(t);
  const slot = (t: TrackItem) => base.has(tagOf(t).uid) || named.has(t);
  let end = 0;
  queue.forEach((t, i) => {
    if (slot(t)) end = i + 1;
  });
  const next: TrackItem[] = [];
  let k = 0;
  for (const t of queue.slice(0, end)) {
    if (!slot(t)) next.push(t);
    else if (k < placed.length) next.push(placed[k++]);
    else if (!seen(t)) next.push(t);
  }
  next.push(...placed.slice(k), ...queue.slice(end));
  // an entry the edit moved earlier was also met at its old slot
  const once = new Set<TrackItem>();
  useQueueStore.getState().setQueue(next.filter((t) => !once.has(t) && !!once.add(t)));
}

const wire = (t: TrackItem, jam: boolean): NativeQueueEntry => {
  const tag = tagOf(t);
  // who added it means nothing once the jam is over
  return { id: t.id, uid: tag.uid, provider: tag.queued ? "queue" : "context", added_by: jam ? tag.by : null };
};

let publishTimer: ReturnType<typeof setTimeout> | null = null;
let lastSent = "";

function publishNativeQueue(): void {
  publishTimer = null;
  if (!nativeEngine) return;
  const session = useJamStore.getState().session;
  const q = useQueueStore.getState();
  const { currentTrack: current, isRemotePlayback } = usePlayerStore.getState();
  const track = (t: TrackItem) => !isEpisodeId(t.id);
  const out = (t: TrackItem) => wire(t, !!session);
  /* a guest's device follows the jam's queue, which isn't the app's; and
     while another device plays, the app's queue isn't what plays (its
     now-playing is that device's, renewed on every poll) */
  const queue = (session && !session.is_host) || isRemotePlayback ? null : {
    current: current && track(current) ? out(current) : null,
    prev: q.history.slice(-20).filter(track).map(out),
    next: q.queue.slice(0, PUBLISHED).filter(track).map(out),
    context_uri: q.contextUri,
    shuffle: q.shuffle,
    repeat: q.repeat,
  };
  const uids = new Set(queue?.next.map((e) => e.uid) ?? []);
  published = uids;
  const key = JSON.stringify(queue);
  if (key === lastSent) return;
  lastSent = key;
  nativeConnectQueue(queue)
    .then((revision) => {
      if (!revision) return;
      revisions.set(revision, uids);
      if (revisions.size > 8) revisions.delete(revisions.keys().next().value!);
    })
    .catch(() => {
      lastSent = "";
    });
}

function schedulePublish(): void {
  if (!nativeEngine) return;
  if (publishTimer) clearTimeout(publishTimer);
  // a skip changes the queue and the song a beat apart: one report for both
  publishTimer = setTimeout(publishNativeQueue, 150);
}

/* keep the native device's published queue in step with the app's. mounted
   once (useNativeConnect); returns the unsubscribe */
export function followNativeQueue(): () => void {
  const offs = [
    useQueueStore.subscribe((s, p) => {
      if (s.queue !== p.queue || s.history !== p.history || s.shuffle !== p.shuffle || s.repeat !== p.repeat || s.contextUri !== p.contextUri) schedulePublish();
    }),
    usePlayerStore.subscribe((s, p) => {
      if (s.currentTrack !== p.currentTrack || s.isRemotePlayback !== p.isRemotePlayback) schedulePublish();
    }),
    useJamStore.subscribe((s, p) => {
      if (s.session !== p.session || s.native !== p.native) schedulePublish();
    }),
  ];
  schedulePublish();
  return () => {
    offs.forEach((off) => off());
    if (publishTimer) clearTimeout(publishTimer);
  };
}
