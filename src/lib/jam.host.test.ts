import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { followNativeQueue, nativeJamCommand, nativeSetQueue, queuedBy, setJamEngine } from "./jam";
import { jamRole, useJamStore } from "../store/jam.store";
import { usePlayerStore } from "../store/player.store";
import { useQueueStore } from "../store/queue.store";
import type { JamSession } from "../api/social";
import type { NativeQueue } from "../api/playback";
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

const HOST: JamSession = {
  session_id: "s1", join_token: null, join_url: null, is_host: true, queue_only_mode: false,
  members: [{ id: "me", name: "Me", image_url: null, is_host: true, is_listening: true, is_current_user: true }],
  redirect_commands: false, host_device_id: null, host_device_name: null, is_paused: false,
};

const ids = () => useQueueStore.getState().queue.map((t) => t.id);
const published = () =>
  vi.mocked(invoke).mock.calls.filter(([c]) => c === "native_connect_queue").map(([, a]) => (a as { queue: NativeQueue | null }).queue);

beforeEach(() => {
  vi.useRealTimers();
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  setJamEngine(true);
  useJamStore.setState({ session: HOST, held: false });
  useQueueStore.getState().playContext(["cur", "c1", "c2"].map(track), 0, null, "spotify:playlist:x");
});

it("a native host keeps the app's own queue", () => {
  expect(jamRole()).toBeNull();
  expect(nativeJamCommand({ action: "next" })).toBe(false);
  setJamEngine(false);
  expect(jamRole()).toBe("host");
});

it("queues after earlier adds, ahead of the playing list, with who added it", () => {
  useQueueStore.getState().enqueue(track("mine"));
  useQueueStore.getState().enqueue(track("mine2"));
  expect(ids()).toEqual(["mine", "mine2", "c1", "c2"]);
  expect(queuedBy(useQueueStore.getState().queue[0])).toBe("me");
});

it("applies a remote's set_queue by uid and keeps what it didn't see", async () => {
  vi.useFakeTimers();
  const stop = followNativeQueue();
  useQueueStore.getState().enqueue(track("q"));
  vi.advanceTimersByTime(200);
  const sent = published().slice(-1)[0]!;
  expect(sent.next.map((e) => [e.id, e.provider, e.added_by])).toEqual([["q", "queue", "me"], ["c1", "context", null], ["c2", "context", null]]);
  expect(sent.context_uri).toBe("spotify:playlist:x");
  const [q, , c2] = sent.next;
  const kept = useQueueStore.getState().queue[1];
  vi.useRealTimers();

  // a guest moved c2 up, dropped c1 and added a song of their own
  await nativeSetQueue([
    { id: c2.id, uid: c2.uid, provider: "context", queued_by: null },
    { id: q.id, uid: q.uid, provider: "queue", queued_by: null },
    { id: "new", uid: "theirs", provider: "queue", queued_by: "pal" },
  ]);
  expect(ids()).toEqual(["c2", "q", "new"]);
  expect(useQueueStore.getState().queue).not.toContain(kept);
  expect(queuedBy(useQueueStore.getState().queue[1])).toBe("me");
  expect(queuedBy(useQueueStore.getState().queue[2])).toBe("pal");
  stop();
});

it("a stale set_queue neither replays a song nor drops what it never saw", async () => {
  useQueueStore.getState().playContext(["cur", "c1", "c2", "c3"].map(track), 0, null, null);
  const ep = { ...track("spotify:episode:e1") };
  const q0 = useQueueStore.getState().queue;
  useQueueStore.getState().setQueue([q0[0], ep, q0[1], q0[2]]);
  vi.useFakeTimers();
  const stop = followNativeQueue();
  vi.advanceTimersByTime(200);
  const sent = published().slice(-1)[0]!;
  expect(sent.next.map((e) => e.id)).toEqual(["c1", "c2", "c3"]);
  const [c1, , c3] = sent.next;
  stop();
  vi.useRealTimers();

  // c1 starts playing and the host queues a song before anything is published again
  const [first, ...rest] = useQueueStore.getState().queue;
  useQueueStore.setState({ queue: rest });
  usePlayerStore.getState().setCurrentTrack(first);
  useQueueStore.getState().enqueue(track("mine"));

  // the guest's edit was made on the old queue: c3 before c1, c2 removed
  await nativeSetQueue([
    { id: c3.id, uid: c3.uid, provider: "context", queued_by: null },
    { id: c1.id, uid: c1.uid, provider: "context", queued_by: null },
  ]);
  expect(ids()).toEqual(["mine", "spotify:episode:e1", "c3"]);
  usePlayerStore.getState().clear();
});

it("publishes nothing while another device plays", () => {
  vi.useFakeTimers();
  const stop = followNativeQueue();
  usePlayerStore.setState({ isRemotePlayback: true });
  vi.advanceTimersByTime(200);
  expect(published().slice(-1)[0]).toBeNull();
  stop();
  usePlayerStore.setState({ isRemotePlayback: false });
});

it("leaves who added a song out once the jam is over", () => {
  useQueueStore.getState().enqueue(track("mine"));
  useJamStore.setState({ session: null });
  vi.useFakeTimers();
  const stop = followNativeQueue();
  vi.advanceTimersByTime(200);
  const sent = published().slice(-1)[0]!;
  expect(sent.next[0]).toMatchObject({ id: "mine", provider: "queue", added_by: null });
  expect(queuedBy(useQueueStore.getState().queue[0])).toBeNull();
  stop();
});

it("a guest publishes no queue of its own", async () => {
  vi.useFakeTimers();
  const stop = followNativeQueue();
  useJamStore.setState({ session: { ...HOST, is_host: false } });
  vi.advanceTimersByTime(200);
  expect(published().slice(-1)[0]).toBeNull();
  stop();
  usePlayerStore.getState().clear();
});
