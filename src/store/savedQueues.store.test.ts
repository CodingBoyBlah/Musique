import { beforeEach, expect, it } from "vitest";
import { useSavedQueues } from "./savedQueues.store";
import type { TrackItem } from "../types/spotify";

const t = (id: string) => ({ id, name: id, duration_ms: 1000, explicit: false, artists: [], album: null }) as TrackItem;

beforeEach(() => useSavedQueues.setState({ queues: [] }));

it("saves the queue without queue flags, newest first, and can rename and delete it", () => {
  const s = useSavedQueues.getState();
  const a = s.save("Morning", [t("a"), { ...t("b"), queued: true } as TrackItem]);
  const b = s.save("  Night  ", [t("c")]);
  expect(useSavedQueues.getState().queues.map((q) => q.name)).toEqual(["Night", "Morning"]);
  expect(Object.keys(a!.tracks[1])).not.toContain("queued");
  s.rename(b!.id, "Late");
  expect(useSavedQueues.getState().queues[0].name).toBe("Late");
  s.remove(a!.id);
  expect(useSavedQueues.getState().queues.map((q) => q.name)).toEqual(["Late"]);
});

it("won't save an empty queue or a blank name", () => {
  const s = useSavedQueues.getState();
  expect(s.save("Empty", [])).toBeNull();
  expect(s.save("   ", [t("a")])).toBeNull();
  expect(useSavedQueues.getState().queues).toEqual([]);
});
