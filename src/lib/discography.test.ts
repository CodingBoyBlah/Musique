import { expect, it } from "vitest";
import type { AlbumItem } from "../types/spotify";
import { splitDiscography } from "./discography";

const al = (id: string, album_type = "album") => ({ id, name: id, album_type, image_url: null, release_date: "2020" }) as unknown as AlbumItem;

it("pulls Spotify's compilations out of the albums, and keeps Apple's", () => {
  const d = splitDiscography([al("a1"), al("c1", "compilation"), al("a2")], [al("s1", "single")], [al("c2", "compilation"), al("c3")]);
  expect(d.albums.map((a) => a.id)).toEqual(["a1", "a2"]);
  expect(d.singles.map((a) => a.id)).toEqual(["s1"]);
  expect(d.compilations.map((a) => a.id)).toEqual(["c1", "c2", "c3"]);
});

it("never shows a release in two tabs", () => {
  const d = splitDiscography([al("x", "compilation")], [], [al("x", "compilation")]);
  expect(d.compilations.map((a) => a.id)).toEqual(["x"]);
  expect(d.albums).toEqual([]);
});
