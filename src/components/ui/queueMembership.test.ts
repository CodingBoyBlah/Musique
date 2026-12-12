import { describe, expect, it } from "vitest";
import { queueHasTrack } from "./queueMembership";

describe("queue membership", () => {
  it("keeps membership correct for duplicates, empty queues and missing tracks", () => {
    const queue = [{ id: "a", queued: true }, { id: "a", queued: true }, { id: "b", queued: true }];
    expect(queueHasTrack(queue, "a")).toBe(true);
    expect(queueHasTrack(queue, "b")).toBe(true);
    expect(queueHasTrack(queue, "c")).toBe(false);
    expect(queueHasTrack([], "a")).toBe(false);
  });

  it("reflects removals and additions in a new queue snapshot", () => {
    const before = [{ id: "a", queued: true }, { id: "b", queued: true }];
    const after = [{ id: "b", queued: true }, { id: "c", queued: true }];
    expect(queueHasTrack(before, "a")).toBe(true);
    expect(queueHasTrack(after, "a")).toBe(false);
    expect(queueHasTrack(after, "c")).toBe(true);
    expect(queueHasTrack(before, "c")).toBe(false);
  });

  it("counts only songs queued by hand, not the rest of the playing context", () => {
    const queue = [{ id: "q", queued: true }, { id: "ctx" }];
    expect(queueHasTrack(queue, "q")).toBe(true);
    expect(queueHasTrack(queue, "ctx")).toBe(false);
  });

  it("reads queue entries once across a whole list of row subscriptions", () => {
    let reads = 0;
    const queue = Array.from({ length: 1000 }, (_, index) => ({
      queued: true,
      get id() {
        reads++;
        return String(index);
      },
    }));
    for (let index = 0; index < 1000; index++) {
      expect(queueHasTrack(queue, String(index))).toBe(true);
    }
    expect(reads).toBe(1000);
    expect(queueHasTrack(queue, "missing")).toBe(false);
    expect(reads).toBe(1000);
  });
});
