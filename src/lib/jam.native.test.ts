import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { jamTrackEnded, leftJam, nativeJamCommand, setJamEngine } from "./jam";
import { useJamStore } from "../store/jam.store";
import { usePlayerStore } from "../store/player.store";
import type { JamSession } from "../api/social";
import type { TrackItem } from "../types/spotify";

vi.hoisted(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/internal", () => ({
  getTracksMetadata: vi.fn(async (ids: string[]) => ids.map((id) => track(id))),
}));

function track(id: string): TrackItem {
  return { id, name: id, duration_ms: 180_000, explicit: false, artists: [], album: null };
}

const GUEST: JamSession = {
  session_id: "s1", join_token: null, join_url: null, is_host: false, members: [], queue_only_mode: false,
  redirect_commands: true, host_device_id: null, host_device_name: null, is_paused: false,
};

const flush = () => new Promise((r) => setTimeout(r, 0));
const upcoming = () => useJamStore.getState().connect?.next.map((e) => e.uri.slice("spotify:track:".length));
const played = () => vi.mocked(invoke).mock.calls.filter(([c]) => c === "resume_or_play").map(([, a]) => (a as { id: string }).id);
const last = () => played().slice(-1)[0];

beforeEach(async () => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  setJamEngine(true);
  await leftJam(true);
  usePlayerStore.getState().clear();
  useJamStore.setState({ session: GUEST, held: false });
});

it("ignores commands outside a jam", () => {
  useJamStore.setState({ session: null });
  expect(nativeJamCommand({ action: "next" })).toBe(false);
});

it("plays the jam's handover and keeps its queue", async () => {
  nativeJamCommand({ action: "transfer", track_id: "b", position_ms: 5000, paused: false, context_uri: null, queue: ["a", "b", "c", "d"] });
  await flush();
  expect(played()).toEqual(["b"]);
  expect(upcoming()).toEqual(["c", "d"]);
  expect(usePlayerStore.getState().currentTrack?.id).toBe("b");
});

it("puts added songs after earlier additions and follows set_queue and skips", async () => {
  nativeJamCommand({ action: "transfer", track_id: "a", position_ms: 0, paused: false, context_uri: null, queue: ["a", "x", "y"] });
  nativeJamCommand({ action: "queue", track_id: "q1", queued_by: "pal" });
  nativeJamCommand({ action: "queue", track_id: "q2" });
  expect(upcoming()).toEqual(["q1", "q2", "x", "y"]);
  expect(useJamStore.getState().connect?.next[0].queued_by).toBe("pal");

  nativeJamCommand({ action: "set_queue", tracks: [
    { id: "q2", uri: "spotify:track:q2", uid: "", provider: "queue", queued_by: null },
    { id: "y", uri: "spotify:track:y", uid: "", provider: "context", queued_by: null },
  ] });
  expect(upcoming()).toEqual(["q2", "y"]);

  nativeJamCommand({ action: "skip_to", track_id: "y" });
  await flush();
  expect(upcoming()).toEqual([]);
  expect(last()).toBe("y");
});

it("moves on at the end of a song, but not for a guest who paused", async () => {
  nativeJamCommand({ action: "transfer", track_id: "a", position_ms: 0, paused: false, context_uri: null, queue: ["a", "b", "c"] });
  await flush();
  jamTrackEnded("a");
  await flush();
  expect(last()).toBe("b");

  // a late or doubled end for the song before moves nothing
  jamTrackEnded("a");
  await flush();
  expect(last()).toBe("b");
  expect(upcoming()).toEqual(["c"]);

  useJamStore.setState({ held: true });
  jamTrackEnded("b");
  await flush();
  expect(last()).toBe("b");
  expect(upcoming()).toEqual(["c"]);
});

it("loads a paused handover paused, and restarts a song asked for again", async () => {
  nativeJamCommand({ action: "transfer", track_id: "a", position_ms: 7000, paused: true, context_uri: null, queue: ["a"] });
  await flush();
  expect(played()).toEqual([]);
  expect(vi.mocked(invoke)).toHaveBeenCalledWith("jam_load_paused", { id: "a", positionMs: 7000 });

  nativeJamCommand({ action: "skip_to", track_id: "a" });
  await flush();
  const calls = vi.mocked(invoke).mock.calls.map(([c]) => c);
  expect(calls.slice(-2)).toEqual(["seek_playback", "resume_or_play"]);
});

it("stays quiet through a handover while held", async () => {
  useJamStore.setState({ held: true });
  nativeJamCommand({ action: "transfer", track_id: "a", position_ms: 0, paused: false, context_uri: null, queue: ["a", "b"] });
  await flush();
  expect(played()).toEqual([]);
  expect(useJamStore.getState().connect?.track?.uri).toBe("spotify:track:a");
});
