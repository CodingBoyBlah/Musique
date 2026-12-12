import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../lib/jam", () => ({ jamCycleRepeat: vi.fn(), jamEnqueue: vi.fn(), jamToggleShuffle: vi.fn(), nativeHostEnqueue: vi.fn() }));
vi.mock("./jam.store", () => ({ jamRole: () => null, nativeHost: () => false }));
vi.mock("../api/connect", () => ({ remoteAddToQueue: vi.fn(), remoteSetShuffle: vi.fn(), remoteSetRepeat: vi.fn() }));

const { useQueueStore, queuedCount, interleaveSmart, smartShuffleAvailable } = await import("./queue.store");
import type { TrackItem } from "../types/spotify";

const t = (id: string) => ({ id, name: id, duration_ms: 1000, explicit: false, artists: [], album: null }) as TrackItem;
const ids = () => useQueueStore.getState().queue.map((x) => x.id);

beforeEach(() => {
  useQueueStore.setState({ queue: [], history: [], contextTracks: [], contextId: null, contextUri: null, shuffle: false, smart: false, repeat: "none" });
});

it("plays queued songs before the rest of the album, in the order they were queued", () => {
  const s = useQueueStore.getState();
  s.playContext([t("a1"), t("a2"), t("a3")], 0, "album");
  s.enqueue(t("q1"));
  s.enqueue(t("q2"));
  expect(ids()).toEqual(["q1", "q2", "a2", "a3"]);
  expect(queuedCount(useQueueStore.getState().queue)).toBe(2);
});

it("play next goes in front of everything", () => {
  const s = useQueueStore.getState();
  s.playContext([t("a1"), t("a2")], 0, "album");
  s.enqueue(t("q1"));
  s.playNext(t("n1"));
  expect(ids()).toEqual(["n1", "q1", "a2"]);
});

it("shuffle leaves the queued songs where they are", () => {
  const s = useQueueStore.getState();
  s.playContext(Array.from({ length: 30 }, (_, i) => t(`a${i}`)), 0, "album");
  s.enqueue(t("q1"));
  s.toggleShuffle();
  expect(ids().slice(0, 1)).toEqual(["q1"]);
  expect(ids()).toHaveLength(30);
  useQueueStore.getState().toggleShuffle();
  // nothing is marked current in this test, so a0 counts as still to come
  expect(ids().slice(0, 3)).toEqual(["q1", "a0", "a1"]);
});

it("going back puts the context song after the queued ones", () => {
  const s = useQueueStore.getState();
  s.playContext([t("a1"), t("a2"), t("a3")], 0, "album");
  const a2 = useQueueStore.getState().advance(t("a1"))!;
  useQueueStore.getState().enqueue(t("q1"));
  useQueueStore.getState().previous(a2);
  expect(ids()).toEqual(["q1", "a2", "a3"]);
});

it("smart shuffle mixes one recommendation in after every three songs, after the hand-queued block", () => {
  const queue = [{ ...t("q1"), queued: true as const }, t("a"), t("b"), t("c"), t("d"), t("e"), t("f")];
  const out = interleaveSmart(queue, [t("r1"), t("r2"), t("a")]);
  expect(out.map((x) => x.id)).toEqual(["q1", "a", "b", "c", "r1", "d", "e", "f", "r2"]);
  expect(out.filter((x) => x.smart).map((x) => x.id)).toEqual(["r1", "r2"]);
  // refilling replaces the old picks instead of stacking them
  expect(interleaveSmart(out, [t("r3")]).filter((x) => x.smart).map((x) => x.id)).toEqual(["r3"]);
});

it("turning shuffle off takes the smart picks out", () => {
  useQueueStore.setState({ queue: [t("a"), { ...t("r"), smart: true }], shuffle: true, smart: true, contextUri: "spotify:album:x" });
  useQueueStore.getState().toggleShuffle();
  const s = useQueueStore.getState();
  expect(s.shuffle).toBe(false);
  expect(s.smart).toBe(false);
  expect(s.queue.map((x) => x.id)).toEqual(["a"]);
});

it("smart shuffle is offered for playlists and liked songs only", () => {
  expect(smartShuffleAvailable("spotify:playlist:abc")).toBe(true);
  expect(smartShuffleAvailable("spotify:collection:tracks")).toBe(true);
  expect(smartShuffleAvailable("spotify:album:abc")).toBe(false);
  expect(smartShuffleAvailable(null)).toBe(false);
});
