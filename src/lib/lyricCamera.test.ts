import { describe, expect, it } from "vitest";
import { planMove } from "./lyricCamera";

describe("lyric camera", () => {
  it("ignores sub-pixel corrections and moves for a new line", () => {
    expect(planMove(103, 100, 1000, 0)).toEqual({ kind: "stay" });
    expect(planMove(160, 100, 1000, 0)).toEqual({ kind: "move" });
  });

  it("takes a burst of fast lines as one move", () => {
    expect(planMove(200, 100, 1050, 1000)).toEqual({ kind: "wait", ms: 70 });
    expect(planMove(200, 100, 1200, 1000)).toEqual({ kind: "move" });
  });
});
