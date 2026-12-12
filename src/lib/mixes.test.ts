import { expect, it } from "vitest";
import type { HomeFeed, HomeItem } from "../api/internal";
import { collectMixes } from "./mixes";

const pl = (id: string, name: string): HomeItem => ({ kind: "playlist", id, name, subtitle: null, image_url: null });

it("picks the account's mixes out of the feed, Daily Mixes first, each once", () => {
  const feed: HomeFeed = {
    greeting: null,
    shortcuts: [pl("37i9dQZF1E39abc", "Daily Mix 3")],
    sections: [
      { id: "a", title: "Made For You", items: [pl("37i9dQZF1E4xyz", "Radiohead Mix"), pl("37i9dQZF1E35def", "Daily Mix 1"), pl("37i9dQZF1E39abc", "Daily Mix 3")] },
      { id: "b", title: "Your top mixes", items: [pl("37i9dQZEVXcDW", "Discover Weekly"), pl("37i9dQZF1DZ06evO", "This Is Radiohead"), { kind: "album", id: "37i9dQZF1Eal", name: "Not a playlist", subtitle: null, image_url: null }] },
    ],
  };
  expect(collectMixes(feed).map((m) => m.name)).toEqual(["Daily Mix 1", "Daily Mix 3", "Radiohead Mix", "Discover Weekly"]);
});

it("finds Apple Music's personal mixes", () => {
  const feed: HomeFeed = { greeting: null, sections: [{ id: "a", title: "Made for You", items: [pl("pl.pm-abc", "Favorites Mix"), pl("pl.u-xyz", "My playlist")] }] };
  expect(collectMixes(feed).map((m) => m.name)).toEqual(["Favorites Mix"]);
  expect(collectMixes(undefined)).toEqual([]);
});
