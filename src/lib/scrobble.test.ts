import { describe, expect, it } from "vitest";
import type { TrackItem } from "../types/spotify";
import { heardMs, notePaused, notePlaying, shouldScrobble, startScrobble } from "./scrobble";

const track = (durationMs: number, artists = ["Radiohead", "Thom Yorke"]) =>
  ({
    id: "t",
    name: "Paranoid Android",
    artists: artists.map((name) => ({ id: name, name })),
    album: { id: "a", name: "OK Computer", image_url: null },
    duration_ms: durationMs,
  }) as unknown as TrackItem;

describe("scrobble", () => {
  it("files the play under the primary artist only", () => {
    expect(startScrobble(track(383_000), 0).artist).toBe("Radiohead");
  });

  it("counts after half the track has been heard", () => {
    const s = startScrobble(track(200_000), 0);
    expect(shouldScrobble(s, 99_000)).toBe(false);
    expect(shouldScrobble(s, 100_000)).toBe(true);
  });

  it("caps the requirement at 4 minutes for long tracks", () => {
    const s = startScrobble(track(20 * 60_000), 0);
    expect(shouldScrobble(s, 239_000)).toBe(false);
    expect(shouldScrobble(s, 240_000)).toBe(true);
  });

  it("doesn't count time spent paused", () => {
    const s = startScrobble(track(200_000), 0);
    notePaused(s, 30_000);
    // ten minutes paused
    notePlaying(s, 630_000);
    expect(heardMs(s, 640_000)).toBe(40_000);
    expect(shouldScrobble(s, 640_000)).toBe(false);
    expect(shouldScrobble(s, 700_000)).toBe(true);
  });

  it("ignores repeated pause/play events", () => {
    const s = startScrobble(track(200_000), 0);
    notePlaying(s, 5_000);
    notePaused(s, 10_000);
    notePaused(s, 50_000);
    expect(heardMs(s, 60_000)).toBe(10_000);
  });

  it("never scrobbles short tracks, episodes, or twice", () => {
    expect(shouldScrobble(startScrobble(track(29_000), 0), 29_000)).toBe(false);
    expect(shouldScrobble(startScrobble(track(200_000), 0, true), 200_000)).toBe(false);
    expect(shouldScrobble(startScrobble(track(200_000, []), 0), 200_000)).toBe(false);
  });
});
